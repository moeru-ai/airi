<script setup lang="ts">
import type { LayerEdit } from '@proj-airi/stage-ui-k2d/writer'

import { maxFileBytes } from '@proj-airi/stage-ui-k2d/format'
import { K2DDraft, layerControls } from '@proj-airi/stage-ui-k2d/writer'
import { Alert, Button, FieldCheckbox, FieldCombobox, FieldRange, FieldSelect, Skeleton } from '@proj-airi/ui'
import { useFileDialog } from '@vueuse/core'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useDownload } from '../../../../composables/download'

const props = defineProps<{ file: File, locked: boolean }>()
const emit = defineEmits<{ draft: [file?: File] }>()
const { t } = useI18n()
const session = shallowRef<K2DDraft>()
const draft = shallowRef<File>()
const selected = ref('')
const busy = ref(false)
const failed = ref(false)
const visible = ref(true)
const opacity = ref(1)
const gain = ref(1)
const hue = ref(0)
const binding = ref<NonNullable<LayerEdit['binding']>>('hem')
const replacement = shallowRef<File>()
let generation = 0

const model = shallowRef<K2DDraft['model']>()
const layer = computed(() => model.value?.layers[Number(selected.value)])
const options = computed(() => model.value?.layers.map((item, index) => ({
  label: item.name,
  value: String(index),
})) ?? [])
const available = computed(() => model.value && layer.value && layerControls(model.value, layer.value))
const bindings = computed(() => [
  { value: 'hem' as const, label: t('settings.model-select.k2d.hem') },
  ...(model.value?.limbs.arms ?? []).map(arm => ({
    value: arm.side,
    label: arm.side < 0 ? t('settings.model-select.k2d.left') : t('settings.model-select.k2d.right'),
  })),
])
const picker = useFileDialog({ accept: 'image/png,image/webp', multiple: false, reset: true })
picker.onChange(files => replacement.value = files?.[0])

async function load() {
  const token = ++generation
  failed.value = false
  try {
    if (props.file.size > maxFileBytes)
      throw new RangeError('K2D_FILE_LIMIT')
    const bytes = new Uint8Array(await props.file.arrayBuffer())
    if (token !== generation)
      return
    session.value = new K2DDraft(bytes)
    model.value = session.value.model
    selected.value = '0'
  }
  catch {
    if (token === generation)
      failed.value = true
  }
}

function resetFields() {
  const item = layer.value
  if (!item)
    return
  visible.value = !item.hidden
  opacity.value = item.opacity
  binding.value = item.dressHem ? 'hem' : item.limbSide ?? 'hem'
  gain.value = available.value?.gain ?? 1
  hue.value = 0
  replacement.value = undefined
  failed.value = false
}

function preview(file?: File) {
  model.value = session.value?.model
  draft.value = file
  emit('draft', file)
}

async function apply() {
  const editor = session.value
  const item = layer.value
  const controls = available.value
  if (!editor || !item || !controls || busy.value)
    return
  const token = generation
  busy.value = true
  failed.value = false
  try {
    const edit: LayerEdit = {}
    if (!controls.automatic) {
      if (visible.value === item.hidden)
        edit.hidden = !visible.value
      if (opacity.value !== item.opacity)
        edit.opacity = opacity.value
    }
    if (controls.attach && binding.value !== (item.dressHem ? 'hem' : item.limbSide))
      edit.binding = binding.value
    if (controls.gain !== undefined && gain.value !== controls.gain)
      edit.gain = gain.value
    if (replacement.value)
      edit.texture = replacement.value
    if (hue.value)
      edit.hue = hue.value
    if (!Object.keys(edit).length)
      return
    const next = await editor.apply(Number(selected.value), edit)
    if (generation === token)
      preview(next)
  }
  catch {
    failed.value = true
  }
  finally {
    busy.value = false
  }
}

function discard() {
  session.value = undefined
  preview()
  void load()
}

function download() {
  if (draft.value)
    useDownload(draft.value, `${props.file.name.replace(/\.k2d$/i, '')}-edited.k2d`).download()
}

watch(layer, resetFields)
onScopeDispose(() => generation++)
void load()
</script>

<template>
  <p :class="['text-xs leading-relaxed text-neutral-600 dark:text-neutral-300']">
    {{ t('settings.model-select.k2d.editHint') }}
  </p>
  <template v-if="layer && available">
    <fieldset :disabled="busy" :class="['min-w-0 flex flex-col gap-4']">
      <FieldCombobox
        v-model="selected"
        :label="t('settings.model-select.k2d.layer')"
        :options="options"
        layout="vertical"
        :disabled="busy"
      />
      <template v-if="!available.automatic">
        <FieldCheckbox v-model="visible" :label="t('settings.model-select.k2d.visible')" />
        <FieldRange
          v-model="opacity" as="div" :label="t('settings.model-select.k2d.layerOpacity')"
          :format-value="value => `${Math.round(value * 100)}%`"
        />
      </template>
      <p v-else :class="['text-xs text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.model-select.k2d.locked') }}
      </p>
      <FieldRange
        v-if="available.tint"
        v-model="hue" as="div" :min="-180" :max="180" :step="1" :default-value="0"
        :label="t('settings.model-select.k2d.hue')" :format-value="value => `${value}°`"
      />
      <FieldRange
        v-if="available.gain !== undefined"
        v-model="gain" as="div" :min="0" :max="Math.max(2, available.gain)" :step="0.05"
        :label="t('settings.model-select.k2d.gain')"
      />
      <FieldSelect
        v-if="available.attach"
        v-model="binding" :options="bindings" :label="t('settings.model-select.k2d.binding')"
      />
      <div :class="['flex flex-wrap items-center justify-between gap-2 text-xs']">
        <Button variant="secondary" @click="picker.open()">
          {{ t('settings.model-select.k2d.replace') }}
        </Button>
        <span>{{ t('settings.model-select.k2d.size', { width: layer.w, height: layer.h }) }}</span>
        <span v-if="replacement" :class="['truncate']">{{ replacement.name }}</span>
      </div>
      <Alert v-if="failed" tone="danger" :title="t('settings.model-select.k2d.invalidEdit')" />
      <Button :loading="busy" :disabled="locked" @click="apply">
        {{ t('settings.model-select.k2d.apply') }}
      </Button>
      <div v-if="draft" :class="['flex flex-wrap gap-2']">
        <Button variant="secondary" @click="preview(session?.undo())">
          {{ t('settings.model-select.k2d.undo') }}
        </Button>
        <Button variant="secondary" @click="discard">
          {{ t('settings.model-select.k2d.discard') }}
        </Button>
        <Button :disabled="locked" @click="download">
          {{ t('settings.model-select.k2d.export') }}
        </Button>
      </div>
    </fieldset>
  </template>
  <template v-else-if="failed">
    <Alert tone="danger" :title="t('settings.model-select.k2d.invalid')" />
    <Button @click="load">
      {{ t('settings.model-select.k2d.retry') }}
    </Button>
  </template>
  <Skeleton v-else animation="none" :class="['h-48 w-full']" />
</template>
