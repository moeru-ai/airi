<script setup lang="ts">
import type { BeatSyncDetectorState } from '@proj-airi/stage-shared/beat-sync'

import {
  DEFAULT_BEAT_SYNC_PARAMETERS,
  getBeatSyncInputByteFrequencyData,
  getBeatSyncState,
  listenBeatSyncBeatSignal,
  listenBeatSyncStateChange,
  toggleBeatSync,
  updateBeatSyncParameters,
} from '@proj-airi/stage-shared/beat-sync'
import { AudioSpectrumVisualizer } from '@proj-airi/stage-ui/components'
import { useSettingsBeatSync } from '@proj-airi/stage-ui/stores/settings'
import { Alert, Button, FieldCheckbox, FieldRange, SelectTab, SettingsCard } from '@proj-airi/ui'
import { createTimeline } from 'animejs'
import { nanoid } from 'nanoid'
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const state = ref<BeatSyncDetectorState>()
const frequencies = ref<number[]>([])
const totalFreqHistory = ref<number[]>([])
const isUpdatingFrequencies = ref(false)
const beatSyncSettings = useSettingsBeatSync()
const { parameters, spectrumScale } = storeToRefs(beatSyncSettings)
const spectrumScaleOptions = [
  { label: 'Linear', value: 'linear' as const, icon: 'i-solar:chart-2-bold-duotone' },
  { label: 'Logarithm', value: 'logarithm' as const, icon: 'i-solar:chart-bold-duotone' },
]

const { t } = useI18n()

const beatsHistory = ref<Array<{
  id: string
  energy: number
  normalizedEnergy: number
}>>([])

watch([state, parameters], ([newState, newParameters]) => {
  if (newState?.isActive) {
    updateBeatSyncParameters(toRaw(newParameters))
  }
}, { deep: true, immediate: true })

function normalizeEnergy(energy: number) {
  const base = 2
  const a = 0.5
  return ((base ** energy - 1) / (base - 1)) ** a
}

function onRippleEnter(el: Element, done: () => void) {
  const beatId = (el as HTMLElement).dataset.beatId
  createTimeline()
    .set(el, {
      opacity: 1,
      scale: 0,
    })
    .add(el, {
      opacity: 0,
      scale: 1,
      duration: 2000,
      delay: 0,
      ease: 'out(5)',
      onComplete: () => {
        if (!beatId)
          return

        const idx = beatsHistory.value.findIndex(b => b.id === beatId)
        if (idx >= 0)
          beatsHistory.value.splice(idx, 1)

        done()
      },
    })
}

function resetDefaultParameters() {
  parameters.value = { ...DEFAULT_BEAT_SYNC_PARAMETERS }
}

async function updateFrequencies() {
  frequencies.value = Array.from(await getBeatSyncInputByteFrequencyData())
  totalFreqHistory.value.push(frequencies.value.reduce((a, b) => a + b, 0))

  while (totalFreqHistory.value.length > 50)
    totalFreqHistory.value.shift()

  if (isUpdatingFrequencies.value) {
    requestAnimationFrame(updateFrequencies)
  }
  else {
    frequencies.value = frequencies.value.map(() => 0)
    totalFreqHistory.value = []
  }
}

const noAudioDetected = computed(() => {
  if (!isUpdatingFrequencies.value)
    return false

  if (totalFreqHistory.value.length < 50)
    return false

  return totalFreqHistory.value.reduce((a, b) => a + b, 0) === 0
})

watch(state, async (newState) => {
  if (newState?.isActive) {
    if (!isUpdatingFrequencies.value) {
      isUpdatingFrequencies.value = true
      updateFrequencies()
    }
  }
  else {
    isUpdatingFrequencies.value = false
  }
}, { immediate: true, deep: true })

onMounted(() => {
  getBeatSyncState().then(initialState => state.value = initialState)

  const removeHandlerFns = [
    listenBeatSyncStateChange((newState) => {
      state.value = { ...newState }
    }),
    listenBeatSyncBeatSignal(({ energy }) => {
      beatsHistory.value.unshift({
        id: nanoid(),
        energy,
        normalizedEnergy: normalizeEnergy(energy),
      })
    }),
  ]

  const removeHandlers = () => removeHandlerFns.forEach(fn => fn())
  onUnmounted(() => removeHandlers())
})

onUnmounted(() => {
  isUpdatingFrequencies.value = false
})
</script>

<template>
  <div
    :class="[
      'flex flex-col gap-6',
      'md:flex-row',
    ]"
  >
    <SettingsCard class="md:w-[60%]">
      <div class="flex flex-col gap-6">
        <div class="flex flex-col gap-4">
          <div>
            <h2
              :class="[
                'text-lg text-neutral-500',
                'md:text-2xl',
                'dark:text-neutral-500',
              ]"
            >
              {{ t('settings.pages.modules.beat_sync.sections.audio_source.title') }}
            </h2>
            <div class="text-neutral-400 dark:text-neutral-400">
              <span>{{ t('settings.pages.modules.beat_sync.sections.audio_source.description') }}</span>
            </div>
          </div>

          <div
            :class="[
              'max-w-full',
              'flex flex-row flex-wrap gap-4',
            ]"
          >
            <template v-if="state?.isActive">
              <Button @click="toggleBeatSync(false)">
                {{ t('settings.pages.modules.beat_sync.sections.audio_source.actions.stop') }}
              </Button>
            </template>

            <template v-else>
              <Button @click="toggleBeatSync(true)">
                {{ t('settings.pages.modules.beat_sync.sections.audio_source.actions.start_screen_capture') }}
              </Button>
            </template>
          </div>
        </div>

        <Alert
          v-if="noAudioDetected"
          tone="warning"
          :title="t('settings.pages.modules.beat_sync.sections.audio_source.no_audio.title')"
        >
          {{ t('settings.pages.modules.beat_sync.sections.audio_source.no_audio.description') }}
        </Alert>

        <div class="flex flex-col gap-4">
          <div
            :class="[
              'flex',
              'flex-row items-center justify-between',
            ]"
          >
            <div>
              <h2
                :class="[
                  'text-lg text-neutral-500',
                  'md:text-2xl',
                  'dark:text-neutral-500',
                ]"
              >
                {{ t('settings.pages.modules.beat_sync.sections.parameters.title') }}
              </h2>
              <div class="text-neutral-400 dark:text-neutral-400">
                <span>{{ t('settings.pages.modules.beat_sync.sections.parameters.description') }}</span>
              </div>
            </div>

            <button
              :title="t('settings.pages.modules.beat_sync.sections.parameters.reset')"
              :class="[
                'flex items-center justify-center',
                'rounded-full',
                'bg-transparent',
                'p-2',
                'text-neutral-500',
                'transition-all duration-250 ease-in-out',
                'active:bg-neutral-300',
                'dark:bg-transparent dark:text-neutral-400',
                'hover:bg-neutral-200',
                'dark:active:bg-neutral-700',
                'dark:hover:bg-neutral-800',
              ]"
              @click="resetDefaultParameters"
            >
              <div class="i-solar:refresh-bold-duotone text-xl" />
            </button>
          </div>

          <div
            :class="[
              'max-w-full',
              'flex flex-col gap-4',
            ]"
          >
            <FieldRange
              v-model="parameters.sensitivity"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.sensitivity.label')"
              :min="0"
              :max="1"
              :step="0.01"
              :format-value="value => value.toFixed(1)"
            />

            <FieldRange
              v-model="parameters.minBeatInterval"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.min_beat_interval.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.min_beat_interval.description')"
              :min="0.05"
              :max="1"
              :step="0.01"
              :format-value="value => `${(60 / value).toFixed(1)} BPM / ${value.toFixed(2)} s`"
            />

            <div>
              <h3
                :class="[
                  'text text-neutral-500',
                  'md:text-xl',
                  'dark:text-neutral-500',
                ]"
              >
                {{ t('settings.pages.modules.beat_sync.sections.parameters.advanced_parameters') }}
              </h3>
            </div>

            <FieldRange
              v-model="parameters.lowpassFilterFrequency"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.lowpass_filter_frequency.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.lowpass_filter_frequency.description')"
              :min="20"
              :max="600"
              :step="10"
              :format-value="value => `${value.toFixed(0)} Hz`"
            />

            <FieldRange
              v-model="parameters.highpassFilterFrequency"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.highpass_filter_frequency.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.highpass_filter_frequency.description')"
              :min="150"
              :max="2000"
              :step="10"
              :format-value="value => `${value.toFixed(0)} Hz`"
            />

            <FieldRange
              v-model="parameters.envelopeFilterFrequency"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.envelope_filter_frequency.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.envelope_filter_frequency.description')"
              :min="20"
              :max="200"
              :step="10"
              :format-value="value => `${value.toFixed(0)} Hz`"
            />

            <FieldCheckbox
              v-model="parameters.warmup"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.warmup.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.warmup.description')"
            />

            <FieldCheckbox
              v-model="parameters.adaptiveThreshold"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.adaptive_threshold.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.adaptive_threshold.description')"
            />

            <FieldCheckbox
              v-model="parameters.spectralFlux"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.spectral_flux.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.spectral_flux.description')"
            />

            <FieldRange
              v-model="parameters.bufferDuration"
              :label="t('settings.pages.modules.beat_sync.sections.parameters.parameters.buffer_duration.label')"
              :description="t('settings.pages.modules.beat_sync.sections.parameters.parameters.buffer_duration.description')"
              :min="2"
              :max="10"
              :step="0.5"
              :format-value="value => `${value.toFixed(1)} s`"
            />
          </div>
        </div>
      </div>
    </SettingsCard>

    <div
      :class="[
        'w-full',
        'flex flex-col items-center gap-6',
        'md:w-[40%]',
      ]"
    >
      <h2
        :class="[
          'mb-4',
          'w-full',
          'text-lg text-neutral-500',
          'md:text-2xl',
          'dark:text-neutral-400',
        ]"
      >
        <div class="inline-flex items-center gap-4">
          {{ t('settings.pages.modules.beat_sync.sections.beat_visualizer.title') }}
        </div>
      </h2>

      <div
        :class="[
          'max-w-400px w-full',
          'flex flex-col gap-3',
        ]"
      >
        <div
          :class="[
            'h-64px w-full',
            'overflow-hidden',
            'rounded-2xl',
            'bg-neutral/10',
          ]"
        >
          <AudioSpectrumVisualizer
            v-if="isUpdatingFrequencies"
            :frequencies="frequencies"
            :scale="spectrumScale"
            class="h-full w-full gap-0"
            bars-class="bg-primary-400/50 dark:bg-primary-500/50 rounded-none"
          />
        </div>

        <SelectTab
          v-model="spectrumScale"
          size="sm"
          :options="spectrumScaleOptions"
        />
      </div>

      <TransitionGroup
        tag="div"
        :class="[
          'relative box-border',
          'aspect-square h-full max-h-400px max-w-400px w-full',
          'flex flex-row flex-wrap items-center gap-2',
          'rounded-2xl',
          'bg-neutral/10',
        ]"

        :css="false"
        @enter="onRippleEnter"
      >
        <div
          v-for="beat in beatsHistory"
          :key="beat.id"
          :data-beat-id="beat.id"
          :class="[
            'absolute',
            'h-full w-full',
            'rounded-full',
            'bg-primary/50',
          ]"
        />
      </TransitionGroup>
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.beat_sync.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
