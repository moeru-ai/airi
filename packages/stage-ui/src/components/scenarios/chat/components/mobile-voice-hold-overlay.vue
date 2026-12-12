<script setup lang="ts">
import type { MobileVoiceHoldZone } from '../composables/mobile-voice-hold-gesture'
import type { VoiceComposerPhase } from '../composables/use-voice-composer'

import { computed, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import VoiceWaveform from './voice-waveform.vue'

const props = defineProps<{
  open: boolean
  zone: MobileVoiceHoldZone
  phase: VoiceComposerPhase
  level: number
  elapsed: string
  transcript: string
  transcriptionConfigured: boolean
}>()

const { t } = useI18n()
const cancelPill = useTemplateRef<HTMLElement>('cancelPill')
const transcribePill = useTemplateRef<HTMLElement>('transcribePill')

const isCancel = computed(() => props.zone === 'cancel')
const isTranscribe = computed(() => props.zone === 'transcribe')
const isProcessing = computed(() => props.phase === 'processing')

const bottomHint = computed(() => {
  if (isProcessing.value)
    return t('stage.chat.voice-composer.processing')
  if (isCancel.value)
    return t('stage.chat.voice-composer.release-to-cancel')
  if (isTranscribe.value)
    return t('stage.chat.voice-composer.release-to-transcribe')
  return t('stage.chat.voice-composer.release-to-send')
})

function getActionRects() {
  return {
    cancel: cancelPill.value?.getBoundingClientRect() ?? null,
    transcribe: transcribePill.value?.getBoundingClientRect() ?? null,
  }
}

defineExpose({ getActionRects })
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
      enter-from-class="opacity-0"
      leave-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
      leave-to-class="opacity-0"
    >
      <div
        v-if="open"
        data-testid="mobile-voice-hold-overlay"
        :data-zone="zone"
        :data-phase="phase"
        role="status"
        aria-live="polite"
        :aria-label="bottomHint"
        :class="[
          'fixed inset-0 z-[9998] flex flex-col justify-end overflow-hidden',
          'touch-none select-none [-webkit-touch-callout:none]',
          'bg-neutral-950/32 backdrop-blur-[2px] dark:bg-black/55',
        ]"
      >
        <!-- Center floating glassmorphic waveform & duration capsule (expands with live ASR text in transcribe zone). -->
        <div :class="['pointer-events-none flex flex-1 items-center justify-center px-6 pb-8']">
          <div
            data-testid="mobile-voice-hold-capsule"
            :class="[
              'flex flex-col items-center justify-center border border-solid shadow-xl backdrop-blur-xl',
              'transition-[background-color,border-color,border-radius] duration-150 motion-reduce:transition-none',
              isTranscribe
                ? 'w-full max-w-[min(22rem,calc(100vw-3rem))] gap-3 rounded-3xl px-5 py-4'
                : 'h-16 min-w-64 max-w-[min(22rem,calc(100vw-3rem))] rounded-full px-6',
              isCancel
                ? 'border-red-400/50 bg-red-500/92 text-white'
                : isTranscribe
                  ? 'border-primary-300/60 bg-white/88 text-neutral-900 dark:border-primary-400/40 dark:bg-neutral-800/90 dark:text-neutral-100'
                  : 'border-white/65 bg-white/76 text-neutral-900 dark:border-white/15 dark:bg-neutral-800/82 dark:text-neutral-100',
            ]"
          >
            <p
              v-if="isTranscribe"
              data-testid="mobile-voice-hold-transcript"
              :class="[
                'm-0 max-h-28 w-full overflow-y-auto break-words text-left text-sm leading-relaxed',
                !transcript && 'text-neutral-500 dark:text-neutral-400',
              ]"
            >
              <template v-if="transcript">
                {{ transcript }}
              </template>
              <template v-else-if="transcriptionConfigured">
                {{ t('stage.chat.voice-message.transcribing') }}
              </template>
              <template v-else>
                {{ t('stage.chat.voice-composer.configure-description') }}
              </template>
            </p>
            <div :class="['flex w-full items-center gap-3']">
              <span
                v-if="isProcessing"
                :class="['i-svg-spinners:ring-resize size-4 shrink-0']"
                aria-hidden="true"
              />
              <VoiceWaveform
                v-else
                :level="level"
                :active="phase === 'recording'"
                :tone="zone"
                :class="['h-6 min-w-0 flex-1 text-current']"
              />
              <span
                data-testid="mobile-voice-hold-time"
                :class="['shrink-0 text-sm font-medium tabular-nums']"
              >
                {{ elapsed }}
              </span>
            </div>
          </div>
        </div>

        <!-- Left / right curved action pills hovering above the bottom convex send arc. -->
        <div :class="['pointer-events-none relative z-10 mb-5 flex items-end justify-between gap-4 px-4']">
          <div
            ref="cancelPill"
            data-testid="mobile-voice-cancel-zone"
            :data-active="isCancel"
            :class="[
              'flex h-14 flex-1 -rotate-[7deg] items-center justify-center rounded-full px-5',
              'text-base font-medium shadow-md backdrop-blur-xl',
              'transition-[transform,background-color,color] duration-150 motion-reduce:transition-none',
              isCancel
                ? 'scale-105 bg-red-500 text-white shadow-lg'
                : 'bg-white/84 text-neutral-800 dark:bg-neutral-800/86 dark:text-neutral-100',
            ]"
          >
            {{ t('stage.chat.voice-composer.cancel') }}
          </div>
          <div
            ref="transcribePill"
            data-testid="mobile-voice-transcribe-zone"
            :data-active="isTranscribe"
            :class="[
              'flex h-14 flex-1 rotate-[7deg] items-center justify-center rounded-full px-5',
              'text-base font-medium shadow-md backdrop-blur-xl',
              'transition-[transform,background-color,color] duration-150 motion-reduce:transition-none',
              isTranscribe
                ? 'scale-105 bg-primary-500 text-white shadow-lg'
                : 'bg-white/84 text-neutral-800 dark:bg-neutral-800/86 dark:text-neutral-100',
            ]"
          >
            {{ t('stage.chat.voice-composer.to-text') }}
          </div>
        </div>

        <!-- Bottom convex dome for release-to-send. -->
        <div
          data-testid="mobile-voice-send-zone"
          :data-active="zone === 'send'"
          :class="[
            'pointer-events-none relative flex flex-col items-center justify-center pt-10',
            'pb-[max(2.25rem,env(safe-area-inset-bottom))]',
            'transition-colors duration-150 motion-reduce:transition-none',
            zone === 'send'
              ? 'text-neutral-800 dark:text-neutral-100'
              : 'text-neutral-500 dark:text-neutral-400',
          ]"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            :class="[
              'pointer-events-none absolute inset-0 size-full',
              'transition-colors duration-150 motion-reduce:transition-none',
              zone === 'send'
                ? 'fill-neutral-50/96 dark:fill-neutral-900/96'
                : 'fill-neutral-200/86 dark:fill-neutral-900/78',
            ]"
          >
            <path d="M 0 34 Q 50 -8 100 34 L 100 100 L 0 100 Z" />
          </svg>
          <span
            aria-hidden="true"
            :class="['relative z-10 i-mingcute:mic-line size-6']"
          />
          <span :class="['relative z-10 mt-1.5 text-sm font-medium']">
            {{ bottomHint }}
          </span>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
