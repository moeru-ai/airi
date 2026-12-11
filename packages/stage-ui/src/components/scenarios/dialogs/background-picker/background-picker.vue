<script setup lang="ts">
import type { Ref, ShallowRef } from 'vue'

import type { BackgroundOption } from './types'

import { BasicInputFile } from '@proj-airi/ui'
import { useObjectUrl } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { colorFromElement, patchThemeSamplingHtml2CanvasClone } from '../../../../libs'
import { useSettings } from '../../../../stores/settings'
import { BackgroundGradientOverlay } from '../../../layouts/backgrounds'

const props = withDefaults(defineProps<{
  options: BackgroundOption[]
  allowUpload?: boolean
  idPrefix?: string
}>(), {
  allowUpload: false,
  idPrefix: 'background-',
})

const emit = defineEmits<{
  (e: 'apply', payload: { option: BackgroundOption, color?: string }): void
  (e: 'import', payload: { option: BackgroundOption, color?: string }): void
  (e: 'change', payload: { option: BackgroundOption | undefined }): void
  (e: 'remove', option: BackgroundOption): void
}>()

const { themeColorsHue } = useSettings()
const { t } = useI18n()

const modelValue = defineModel<BackgroundOption | undefined>({ default: undefined })

const previewRef = ref<HTMLElement | null>(null)
const uploadingFiles = ref<File[]>([])
const customOptions = ref<BackgroundOption[]>([])
const blobRefs = new Map<string, ShallowRef<Blob | undefined>>()
const urlRefs = new Map<string, Readonly<Ref<string | undefined>>>()
const selectedId = ref<string | undefined>(modelValue.value?.id)
const busy = ref(false)

const mergedOptions = computed(() => {
  const propIds = new Set(props.options.map(o => o.id))
  return [...props.options, ...customOptions.value.filter(o => !propIds.has(o.id))]
})
const selectedOption = computed(() => mergedOptions.value.find(option => option.id === selectedId.value))
const enableBlur = ref(modelValue.value?.blur ?? false)
const previewColor = ref<string | undefined>(undefined)

watch(() => modelValue.value?.id, (id) => {
  if (id === undefined)
    return
  enableBlur.value = modelValue.value?.blur ?? false
})

function ensureObjectUrl(id: string, file: File) {
  let blobRef = blobRefs.get(id)
  let urlRef = urlRefs.get(id)

  if (!blobRef || !urlRef) {
    blobRef = shallowRef<Blob | undefined>(file)
    blobRefs.set(id, blobRef)
    urlRef = useObjectUrl(blobRef)
    urlRefs.set(id, urlRef)
  }

  if (blobRef.value !== file)
    blobRef.value = file

  return urlRef!.value!
}

async function waitForPreviewReady() {
  await nextTick()
  const image = previewRef.value?.querySelector('img')
  if (image && !image.complete) {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        image.addEventListener('load', () => resolve(), { once: true })
        image.addEventListener('error', () => reject(new Error('Preview image failed to load')), { once: true })
      }),
      new Promise<void>(resolve => setTimeout(resolve, 3000)), // 3s timeout safety
    ])
  }
}

onScopeDispose(() => {
  blobRefs.clear()
  urlRefs.clear()
})

watch(modelValue, (value) => {
  selectedId.value = value?.id
})

let previewSamplingToken = 0

watch(selectedOption, async (option) => {
  const token = ++previewSamplingToken
  previewColor.value = undefined
  emit('change', { option })
  if (option?.kind === 'wave') {
    previewColor.value = themeColorsHue.toString()
  }
  else if (option?.kind === 'transparent') {
    enableBlur.value = false
    previewColor.value = 'transparent'
  }
  else if (option) {
    await waitForPreviewReady()
    const result = await colorFromElement(previewRef.value!, {
      mode: 'html2canvas',
      html2canvas: {
        region: {
          x: 0,
          y: 0,
          width: previewRef.value!.offsetWidth,
          height: Math.min(120, previewRef.value!.offsetHeight),
        },
        scale: 0.2, // Use a small scale for faster preview sampling
        backgroundColor: null,
        allowTaint: true,
        useCORS: true,
        onclone: patchThemeSamplingHtml2CanvasClone,
      },
    })
    if (token === previewSamplingToken)
      previewColor.value = result.html2canvas?.average
  }
  else {
    previewColor.value = undefined
  }
})

function getPreviewSrc(option?: BackgroundOption) {
  if (!option)
    return ''

  if (option.file) {
    return ensureObjectUrl(option.id, option.file)
  }

  return option.src ?? ''
}

/** Imports each upload and applies it after its preview mounts. */
async function handleFilesChange(files: File[]) {
  for (const file of files) {
    const option: BackgroundOption = {
      id: `${props.idPrefix}custom-${nanoid(6)}`,
      label: file.name || t('stage.background-picker.custom'),
      file,
      kind: 'image',
    }
    customOptions.value.push(option)
    selectedId.value = option.id

    // Auto-persist: wait for preview to be ready and trigger apply logic
    await nextTick()
    await applySelection(true)
  }
}

watch(uploadingFiles, (files) => {
  handleFilesChange(files ?? [])
})

/** Applies the selected background with its preview settings and sampled color. */
async function applySelection(isImport = false) {
  if (!selectedOption.value)
    return

  busy.value = true
  try {
    const blur = selectedOption.value.kind === 'image' ? enableBlur.value : false

    if (selectedOption.value.kind === 'wave') {
      const color = themeColorsHue.toString()

      const payload = { option: { ...selectedOption.value, blur }, color }
      if (isImport)
        emit('import', payload)
      else
        emit('apply', payload)
      return
    }

    if (selectedOption.value.kind === 'transparent') {
      const payload = { option: { ...selectedOption.value, blur }, color: 'transparent' }
      if (isImport)
        emit('import', payload)
      else
        emit('apply', payload)
      return
    }

    // For standard images, we use the color already being sampled by the watcher.
    // If it's not ready yet, we wait a bit for it.
    if (!previewColor.value) {
      await waitForPreviewReady()
      // Give it a tiny bit more time for the watcher's sampling to finish
      if (!previewColor.value)
        await new Promise(resolve => setTimeout(resolve, 300))
    }

    const payload = { option: { ...selectedOption.value, blur }, color: previewColor.value }
    if (isImport)
      emit('import', payload)
    else
      emit('apply', payload)
  }
  catch (error) {
    console.error('Background application failed:', error)
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <div :class="['h-full min-h-0 flex flex-col py-2']">
    <div :class="['flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1 scrollbar-none']">
      <div :class="['flex flex-col gap-4']">
        <div :class="['grid grid-cols-2 gap-3 md:grid-cols-3']">
          <button
            v-for="option in mergedOptions"
            :key="option.id"
            type="button"
            :class="[
              'background-option group relative rounded-xl p-2 text-left transition-colors',
              'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500',
              option.id === selectedId
                ? 'selected bg-primary-500/12 dark:bg-primary-400/16'
                : 'bg-neutral-100/80 hover:bg-neutral-200/70 dark:bg-neutral-800/45 dark:hover:bg-neutral-800/75',
            ]"
            @click="selectedId = option.id"
          >
            <div :class="['aspect-video w-full overflow-hidden rounded-lg', 'bg-neutral-50 dark:bg-neutral-800/70']">
              <component
                :is="option.component"
                v-if="option.component"
                :class="['h-full w-full']"
              />
              <img
                v-else-if="getPreviewSrc(option)"
                :src="getPreviewSrc(option)"
                :class="['h-full w-full object-cover']"
                loading="lazy"
                decoding="async"
              >
              <div v-else :class="['h-full w-full flex items-center justify-center text-sm text-neutral-500 dark:text-neutral-400']">
                {{ t('stage.background-picker.no-preview') }}
              </div>
            </div>
            <div :class="['mt-2 flex flex-col gap-1']">
              <div :class="['flex items-center justify-between gap-2']">
                <span :class="['text-base text-neutral-800 font-medium dark:text-neutral-100']">{{ option.label }}</span>
                <span
                  v-if="option.id === selectedId"
                  aria-hidden="true"
                  :class="['i-mingcute:check-circle-fill size-4.5 shrink-0 text-primary-500 dark:text-primary-400']"
                />
              </div>
              <span v-if="option.description" :class="['text-xs text-neutral-500 dark:text-neutral-400']">
                {{ option.description }}
              </span>
            </div>
            <div
              v-if="option.removable"
              :class="[
                'trash-button absolute right-2 top-2 z-10 rounded-full p-1',
                'flex cursor-pointer items-center justify-center backdrop-blur-md transition-opacity',
                'bg-neutral-200/50 text-neutral-600 dark:bg-neutral-800/50',
                option.id === selectedId ? 'opacity-100' : 'opacity-0',
              ]"
              :title="t('stage.background-picker.remove')"
              @click.stop="emit('remove', option)"
            >
              <div :class="['i-solar:trash-bin-trash-bold h-4 w-4']" />
            </div>
          </button>
        </div>

        <div v-if="allowUpload" :class="['flex flex-wrap gap-2']">
          <BasicInputFile v-model="uploadingFiles" :class="['cursor-pointer']">
            <div
              :class="[
                'upload-button flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors',
                'bg-neutral-100 text-neutral-600 dark:bg-neutral-800/70 dark:text-neutral-300',
              ]"
            >
              <div :class="['i-mingcute:add-line']" />
              <span>{{ t('stage.background-picker.add-custom') }}</span>
            </div>
          </BasicInputFile>
        </div>

        <div :class="['rounded-xl p-3', 'bg-neutral-50 dark:bg-neutral-900/70']">
          <p :class="['mb-2 text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t('stage.background-picker.preview') }}
          </p>
          <label
            v-if="selectedOption?.kind === 'image'"
            :class="['flex items-center gap-2 pb-2 text-sm text-neutral-700 dark:text-neutral-200']"
          >
            <input v-model="enableBlur" type="checkbox" :class="['accent-primary-500']">
            <span>{{ t('stage.background-picker.blur') }}</span>
          </label>
          <div
            ref="previewRef"
            :class="['relative h-48 overflow-hidden rounded-xl', 'bg-neutral-100 dark:bg-neutral-800']"
          >
            <div
              :class="[
                'h-full w-full transition-all duration-300',
                (enableBlur && selectedOption?.kind === 'image') ? 'blur-md scale-110' : '',
              ]"
            >
              <component
                :is="selectedOption?.component"
                v-if="selectedOption?.component"
                :class="['h-full w-full']"
              />
              <img
                v-else-if="getPreviewSrc(selectedOption)"
                :src="getPreviewSrc(selectedOption)"
                :class="['h-full w-full object-cover']"
              >
              <div v-else :class="['h-full w-full flex items-center justify-center text-neutral-500 dark:text-neutral-400']">
                {{ t('stage.background-picker.select') }}
              </div>
            </div>
            <BackgroundGradientOverlay v-if="selectedOption?.kind === 'image'" :color="previewColor" />
          </div>
        </div>
      </div>
    </div>

    <div :class="['flex justify-end bg-inherit pt-4']">
      <button
        :class="['apply-button rounded-lg bg-primary-500 px-4 py-2 text-sm text-white font-medium shadow transition-transform disabled:cursor-not-allowed disabled:opacity-60']"
        :disabled="!selectedOption || busy"
        @click="() => applySelection()"
      >
        {{ busy ? t('stage.background-picker.sampling') : t('stage.background-picker.apply') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
@media (hover: hover) {
  .background-option:hover:not(.selected) {
    --at-apply: bg-neutral-200/80 dark:bg-neutral-800/80;
  }

  .background-option:hover .trash-button {
    --at-apply: opacity-100;
  }

  .trash-button:hover {
    --at-apply: bg-red-500 text-white;
  }

  .upload-button:hover {
    --at-apply: bg-neutral-200 text-primary-500 dark:bg-neutral-800 dark:text-primary-400;
  }

  .apply-button:hover:not(:disabled) {
    --at-apply: -translate-y-0.5;
  }
}
</style>
