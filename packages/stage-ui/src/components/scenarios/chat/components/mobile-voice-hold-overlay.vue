<script setup lang="ts">
import type { MobileVoiceHoldZone } from '../composables/mobile-voice-hold-gesture'
import type { VoiceComposerPhase } from '../composables/use-voice-composer'

import { BasicButton } from '@proj-airi/ui'
import { useElementSize, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import PoppinText from '../../../widgets/poppin-text/PoppinText.web.vue'
import VoiceWaveform from './voice-waveform.vue'

import { createBlurFadeAnimator } from '../../../widgets/poppin-text/animators'

const props = defineProps<{
  open: boolean
  zone: MobileVoiceHoldZone
  phase: VoiceComposerPhase
  level: number
  elapsed: string
  transcript: string
  transcriptionConfigured: boolean
}>()

const emit = defineEmits<{
  cancel: []
}>()

const COMPACT_CAPSULE_WIDTH_PX = 256
const EXPANDED_CAPSULE_MAX_WIDTH_PX = 352
const COMPACT_CAPSULE_HEIGHT_PX = 64
const CAPSULE_HORIZONTAL_PADDING_PX = 40
const STAGE_HORIZONTAL_PADDING_PX = 48

const { t } = useI18n()
const cancelPill = useTemplateRef<InstanceType<typeof BasicButton>>('cancelPill')
const transcribePill = useTemplateRef<HTMLElement>('transcribePill')
const capsuleStage = useTemplateRef<HTMLElement>('capsuleStage')
const transcriptMeasure = useTemplateRef<HTMLElement>('transcriptMeasure')
const transcriptBox = useTemplateRef<HTMLElement>('transcriptBox')

/** New live transcript graphemes fade in with AIRI's blur-fade stagger. One animator per component so updates do not replay existing graphemes. */
const appear = createBlurFadeAnimator()
const transcriptSession = shallowRef(0)
watch(() => props.open, (isOpen, wasOpen) => {
  if (isOpen && !wasOpen)
    transcriptSession.value += 1
})
const liveTranscriptSegments = computed(() => props.transcript
  ? [{ key: `mobile-hold-${transcriptSession.value}`, text: props.transcript }]
  : [])

const isCancel = computed(() => props.zone === 'cancel')
const isTranscribe = computed(() => props.zone === 'transcribe')
const isProcessing = computed(() => props.phase === 'processing')

const { width: stageWidth } = useElementSize(capsuleStage, undefined, { box: 'content-box' })
const availableWidth = computed(() => {
  if (stageWidth.value > 0)
    return Math.floor(stageWidth.value)
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 390
  return Math.max(COMPACT_CAPSULE_WIDTH_PX, viewportWidth - STAGE_HORIZONTAL_PADDING_PX)
})
const expandedCapsuleWidth = computed(() => Math.min(EXPANDED_CAPSULE_MAX_WIDTH_PX, availableWidth.value))
const compactCapsuleWidth = computed(() => Math.min(COMPACT_CAPSULE_WIDTH_PX, expandedCapsuleWidth.value))
const expandedInnerWidth = computed(() => Math.max(0, expandedCapsuleWidth.value - CAPSULE_HORIZONTAL_PADDING_PX))

const measuredTranscriptHeight = shallowRef(0)
function syncTranscriptHeight() {
  const element = transcriptMeasure.value
  if (!element)
    return
  measuredTranscriptHeight.value = Math.ceil(element.getBoundingClientRect().height)
}
useResizeObserver(transcriptMeasure, syncTranscriptHeight)
watch(
  () => [props.open, props.zone, props.transcript, props.transcriptionConfigured, expandedInnerWidth.value],
  () => {
    void nextTick(() => {
      syncTranscriptHeight()
      if (isTranscribe.value && transcriptBox.value)
        transcriptBox.value.scrollTop = transcriptBox.value.scrollHeight
    })
  },
  { flush: 'post', immediate: true },
)

const capsuleStyle = computed(() => {
  const width = isTranscribe.value ? expandedCapsuleWidth.value : compactCapsuleWidth.value
  const height = isTranscribe.value
    ? (measuredTranscriptHeight.value > 0 ? COMPACT_CAPSULE_HEIGHT_PX + measuredTranscriptHeight.value : undefined)
    : COMPACT_CAPSULE_HEIGHT_PX
  return {
    width: `${width}px`,
    ...(height !== undefined ? { height: `${height}px` } : {}),
  }
})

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
  const cancelElement = cancelPill.value?.$el instanceof HTMLElement ? cancelPill.value.$el : null
  return {
    cancel: cancelElement?.getBoundingClientRect() ?? null,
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
        <!-- Center floating glassmorphic waveform & duration capsule (expands smoothly between measured pixel bounds in transcribe zone). -->
        <div ref="capsuleStage" :class="['pointer-events-none flex flex-1 items-center justify-center px-6 pb-8']">
          <div
            data-testid="mobile-voice-hold-capsule"
            :style="capsuleStyle"
            :class="[
              'box-border flex flex-col justify-end overflow-hidden px-5 py-4 shadow-xl backdrop-blur-xl',
              'transition-[width,height,background-color] duration-200 ease-out motion-reduce:transition-none',
              'rounded-[32px]',
              isCancel
                ? 'bg-red-500/92 text-white'
                : isTranscribe
                  ? 'bg-white/88 text-neutral-900 dark:bg-neutral-800/90 dark:text-neutral-100'
                  : 'bg-white/76 text-neutral-900 dark:bg-neutral-800/82 dark:text-neutral-100',
            ]"
          >
            <div
              :aria-hidden="!isTranscribe"
              :class="[
                'min-h-0 w-full flex-1 overflow-hidden',
                'transition-opacity duration-150 ease-linear motion-reduce:transition-none',
                isTranscribe ? 'opacity-100' : 'opacity-0',
              ]"
            >
              <div
                ref="transcriptMeasure"
                :style="{ width: `${expandedInnerWidth}px` }"
                :class="['pb-3']"
              >
                <p
                  ref="transcriptBox"
                  data-testid="mobile-voice-hold-transcript"
                  :class="[
                    'm-0 max-h-28 w-full overflow-y-auto break-words text-left text-sm leading-relaxed',
                    !transcript && 'text-neutral-500 dark:text-neutral-400',
                  ]"
                >
                  <PoppinText
                    v-if="transcript"
                    as="span"
                    inline
                    :text="liveTranscriptSegments"
                    :animator="appear"
                  />
                  <template v-else-if="transcriptionConfigured">
                    {{ t('stage.chat.voice-message.transcribing') }}
                  </template>
                  <template v-else>
                    {{ t('stage.chat.voice-composer.configure-description') }}
                  </template>
                </p>
              </div>
            </div>
            <div :class="['flex h-8 w-full shrink-0 items-center gap-3']">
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
          <BasicButton
            ref="cancelPill"
            size="unset"
            type="button"
            data-testid="mobile-voice-cancel-zone"
            :data-active="isCancel"
            :disabled="!isProcessing"
            :tabindex="isProcessing ? 0 : -1"
            :aria-label="t('stage.chat.voice-composer.cancel')"
            :class="[
              'h-14 flex-1 -rotate-[7deg] rounded-full px-5',
              'text-base shadow-md backdrop-blur-xl',
              'motion-reduce:transition-none disabled:opacity-100!',
              'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500',
              isProcessing
                ? ['pointer-events-auto', 'cursor-pointer', 'touch-manipulation']
                : 'pointer-events-none',
              isCancel
                ? 'scale-105 bg-red-500 text-white shadow-lg'
                : 'bg-white/84 text-neutral-800 dark:bg-neutral-800/86 dark:text-neutral-100',
            ]"
            @click="emit('cancel')"
          >
            {{ t('stage.chat.voice-composer.cancel') }}
          </BasicButton>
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
