<script setup lang="ts">
import type { NormalizedRectangle } from '@proj-airi/stage-shared/screen-ambient-light'

import type { DisplayPixelRectangle, ScreenAmbientLightDiagnosticsSnapshot } from '../../../../shared/screen-ambient-light-diagnostics'

import { Alert } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { formatPercent } from './format'

const props = defineProps<{
  diagnostics: ScreenAmbientLightDiagnosticsSnapshot
}>()

const { t } = useI18n()
const timestampFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
})
const statusLabel = computed(() => {
  switch (props.diagnostics.status) {
    case 'disabled': return t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.status.disabled')
    case 'starting': return t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.status.starting')
    case 'capturing': return t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.status.capturing')
    case 'forced-color': return t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.status.forced-color')
    case 'error': return t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.status.error')
  }
})
const captureRows = computed(() => [
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.display'),
    value: props.diagnostics.display
      ? `${props.diagnostics.display.id} · ${formatRectangle(props.diagnostics.display.bounds)}`
      : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.video-size'),
    value: props.diagnostics.videoSize
      ? `${props.diagnostics.videoSize.width} × ${props.diagnostics.videoSize.height}`
      : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.sample-size'),
    value: props.diagnostics.frame
      ? `${props.diagnostics.frame.width} × ${props.diagnostics.frame.height}`
      : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.window-bounds'),
    value: props.diagnostics.windowBounds ? formatRectangle(props.diagnostics.windowBounds) : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.excluded-region'),
    value: props.diagnostics.excludedRegion ? formatNormalizedRectangle(props.diagnostics.excludedRegion) : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.exposure'),
    value: props.diagnostics.sampling?.appliedEnvironment
      ? formatPercent(props.diagnostics.sampling.appliedEnvironment.exposure)
      : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.behind-luminance'),
    value: props.diagnostics.sampling?.appliedEnvironment
      ? formatPercent(props.diagnostics.sampling.appliedEnvironment.behindLuminance)
      : '—',
  },
  {
    label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.updated'),
    value: timestampFormatter.format(props.diagnostics.publishedAt),
  },
])
const pixelRows = computed(() => {
  const sampling = props.diagnostics.sampling
  if (!sampling)
    return []

  return [
    {
      label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.pixels.total'),
      value: sampling.totalPixelCount,
    },
    {
      label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.pixels.accepted'),
      value: sampling.acceptedPixelCount,
    },
    {
      label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.pixels.excluded'),
      value: sampling.excludedPixelCount,
    },
    {
      label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.pixels.transparent'),
      value: sampling.transparentPixelCount,
    },
    {
      label: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.pixels.see-through'),
      value: sampling.seeThroughPixelCount,
    },
  ]
})

function formatRectangle(rectangle: DisplayPixelRectangle) {
  return `${Math.round(rectangle.x)}, ${Math.round(rectangle.y)} · ${Math.round(rectangle.width)} × ${Math.round(rectangle.height)}`
}

function formatNormalizedRectangle(rectangle: NormalizedRectangle) {
  return `${formatPercent(rectangle.x)}, ${formatPercent(rectangle.y)} · ${formatPercent(rectangle.width)} × ${formatPercent(rectangle.height)}`
}
</script>

<template>
  <div :class="['grid gap-4']">
    <div :class="['flex flex-wrap items-center justify-between gap-3']">
      <div>
        <div :class="['text-sm font-medium']">
          {{ t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.title') }}
        </div>
        <div :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.capture.description') }}
        </div>
      </div>
      <div :class="['rounded-full bg-neutral-100 px-3 py-1 text-xs font-medium dark:bg-neutral-800']">
        {{ statusLabel }}
      </div>
    </div>

    <Alert v-if="diagnostics.error" tone="danger">
      {{ diagnostics.error }}
    </Alert>

    <dl :class="['grid gap-2', 'md:grid-cols-2']">
      <div
        v-for="row in captureRows"
        :key="row.label"
        :class="['rounded-lg bg-neutral-100/70 px-3 py-2 dark:bg-neutral-800/70']"
      >
        <dt :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ row.label }}
        </dt>
        <dd :class="['mt-0.5 break-all font-mono text-xs tabular-nums']">
          {{ row.value }}
        </dd>
      </div>
    </dl>

    <div v-if="diagnostics.sampling" :class="['grid gap-2']">
      <div :class="['text-sm font-medium']">
        {{ t('tamagotchi.settings.devtools.pages.live2d-ambient-light.diagnostics.pixels.title') }}
      </div>
      <div :class="['grid grid-cols-2 gap-2', 'md:grid-cols-5']">
        <div
          v-for="row in pixelRows"
          :key="row.label"
          :class="['rounded-lg bg-neutral-100/70 px-3 py-2 dark:bg-neutral-800/70']"
        >
          <div :class="['font-mono text-sm tabular-nums']">
            {{ row.value }}
          </div>
          <div :class="['text-xs text-neutral-500 dark:text-neutral-400']">
            {{ row.label }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
