<script setup lang="ts">
import type { K2DSnapshot, Setting } from '@proj-airi/stage-ui-k2d/settings'

import { controls, frameRates, resolveSettings } from '@proj-airi/stage-ui-k2d/settings'
import { Button, FieldRange, SelectTab } from '@proj-airi/ui'
import { computed, defineAsyncComponent, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { useSettingsK2D } from '../../../../stores/settings/k2d'

const props = defineProps<{ file: File, snapshot?: K2DSnapshot, locked: boolean, allowEditor?: boolean }>()
const emit = defineEmits<{ draft: [file?: File] }>()
const Editor = defineAsyncComponent(() => import('./k2d-editor.vue'))
const settings = useSettingsK2D()
const { t } = useI18n()
const group = ref('layout')
const editing = ref(false)
const groups: Record<string, Setting[]> = {
  layout: ['zoom', 'x', 'y', 'opacity', 'renderScale', 'maxFps'],
  motion: ['breath', 'blink', 'gaze', 'head', 'body', 'lipSync'],
  physics: ['hair', 'inertia', 'damping', 'cloth', 'ribbon', 'shadow', 'softness'],
}
const tabs = computed(() => [
  { value: 'layout', label: t('settings.model-select.k2d.layout') },
  { value: 'motion', label: t('settings.model-select.k2d.motion') },
  { value: 'physics', label: t('settings.model-select.k2d.physics') },
  ...(props.allowEditor ? [{ value: 'layers', label: t('settings.model-select.k2d.layers') }] : []),
])
const labels = computed(() => ({
  zoom: t('settings.model-select.k2d.zoom'),
  x: t('settings.model-select.k2d.x'),
  y: t('settings.model-select.k2d.y'),
  opacity: t('settings.model-select.k2d.opacity'),
  renderScale: t('settings.model-select.k2d.renderScale'),
  maxFps: t('settings.model-select.k2d.maxFps'),
  breath: t('settings.model-select.k2d.breath'),
  blink: t('settings.model-select.k2d.blink'),
  gaze: t('settings.model-select.k2d.gaze'),
  head: t('settings.model-select.k2d.head'),
  body: t('settings.model-select.k2d.body'),
  lipSync: t('settings.model-select.k2d.lipSync'),
  hair: t('settings.model-select.k2d.hair'),
  inertia: t('settings.model-select.k2d.inertia'),
  damping: t('settings.model-select.k2d.damping'),
  cloth: t('settings.model-select.k2d.cloth'),
  ribbon: t('settings.model-select.k2d.ribbon'),
  shadow: t('settings.model-select.k2d.shadow'),
  softness: t('settings.model-select.k2d.softness'),
}))
const defaults = computed(() => props.snapshot?.defaults ?? resolveSettings())
const values = computed(() => resolveSettings({ ...defaults.value, ...settings.current }))
const rates = computed(() => frameRates.map(value => ({
  value,
  label: value ? String(value) : t('settings.model-select.k2d.unlimited'),
})))

function format(key: Setting, value: number) {
  if (key === 'softness')
    return String(value)
  if (key === 'shadow')
    return `${value}%`
  return `${Math.round(value * 100)}%`
}

function showDraft(file?: File) {
  editing.value = !!file
  emit('draft', file)
}

onBeforeUnmount(() => emit('draft'))
</script>

<template>
  <div :class="['flex flex-col gap-4 rounded-xl bg-white/85 p-3 backdrop-blur-lg dark:bg-black/75']">
    <div :class="['flex min-w-0 items-center justify-between gap-2 text-sm']">
      <span :title="file.name" :class="['truncate font-medium']">{{ file.name }}</span>
      <span v-if="editing" :class="['shrink-0 text-primary-600 dark:text-primary-300']">{{ t('settings.model-select.k2d.dirty') }}</span>
    </div>
    <SelectTab v-model="group" size="sm" tab-space="compact" :options="tabs" />
    <template v-if="group !== 'layers'">
      <fieldset :disabled="locked" :class="['min-w-0 flex flex-col gap-5', locked && 'opacity-60']">
        <div v-for="key in groups[group]" :key="key" :data-k2d-setting="key">
          <div v-if="snapshot?.unavailable.includes(key)" :class="['text-sm text-neutral-500 dark:text-neutral-400']">
            {{ labels[key] }}
            <p :class="['text-xs']">
              {{ t('settings.model-select.k2d.unavailable') }}
            </p>
          </div>
          <div v-else-if="key === 'maxFps'" :class="['flex flex-col gap-2 text-sm font-medium']">
            {{ labels[key] }}
            <SelectTab
              :model-value="values.maxFps"
              :options="rates"
              tab-space="compact"
              size="sm"
              @update:model-value="settings.set('maxFps', $event, defaults)"
            />
          </div>
          <FieldRange
            v-else
            as="div"
            :label="labels[key]"
            :model-value="values[key]"
            :min="controls[key].min"
            :max="controls[key].max"
            :step="controls[key].step"
            :default-value="defaults[key]"
            :format-value="value => format(key, value)"
            :description="key === 'lipSync' ? t('settings.model-select.k2d.speechHint') : undefined"
            @update:model-value="settings.set(key, $event, defaults)"
          />
        </div>
      </fieldset>
      <p :class="['text-xs leading-relaxed text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.model-select.k2d.savedHere') }}
      </p>
      <Button variant="secondary" :disabled="locked" @click="settings.resetState()">
        {{ t('settings.model-select.k2d.reset') }}
      </Button>
    </template>
    <div
      v-if="allowEditor && (group === 'layers' || editing)"
      v-show="group === 'layers'"
      :class="['flex flex-col gap-4']"
    >
      <Editor :file="file" :locked="locked" @draft="showDraft" />
    </div>
    <p :class="['text-xs leading-relaxed text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.model-select.k2d.description') }}
    </p>
  </div>
</template>
