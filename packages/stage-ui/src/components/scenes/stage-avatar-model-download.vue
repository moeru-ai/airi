<script setup lang="ts">
import { TransitionPresets, usePreferredReducedMotion, useTransition } from '@vueuse/core'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  /** Name of the active card, shown in the message. */
  name: string
  /** The percent of the download. Absent before the first bytes arrive. */
  progress?: number
}>()

const { t } = useI18n()

/** The ring follows the bytes. Chunks arrive in steps, so the ring eases toward each new value instead of jumping. */
const PROGRESS_EASE_MS = 400
const RING_RADIUS = 26
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

const started = computed(() => props.progress !== undefined)
const reducedMotion = usePreferredReducedMotion()
const shownProgress = useTransition(() => props.progress ?? 0, {
  // With reduced motion, the ring and the number take each new value at once.
  duration: computed(() => reducedMotion.value === 'reduce' ? 0 : PROGRESS_EASE_MS),
  transition: TransitionPresets.easeOutCubic,
})
// The ring and the number read the same value in the same frame.
const shownPercent = computed(() => Math.round(shownProgress.value))
const ringOffset = computed(() => RING_CIRCUMFERENCE * (1 - shownProgress.value / 100))
</script>

<template>
  <div
    :class="[
      'pointer-events-none absolute inset-0 z-20 p-6',
      'flex items-center justify-center',
    ]"
  >
    <div
      data-testid="stage-avatar-model-download"
      role="progressbar"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="started ? shownPercent : undefined"
      :aria-label="t('stage.avatar-model-missing.downloading-title', { name })"
      :class="[
        'pointer-events-auto max-w-xs',
        'flex flex-col items-center gap-3 px-6 py-5',
        'rounded-2xl text-center backdrop-blur-md',
        'bg-neutral-50/80 text-neutral-900 dark:bg-neutral-900/70 dark:text-neutral-50',
      ]"
    >
      <div :class="['relative size-16']">
        <svg viewBox="0 0 64 64" :class="['absolute inset-0 size-full -rotate-90']" aria-hidden="true">
          <circle
            cx="32" cy="32" :r="RING_RADIUS"
            fill="none" stroke-width="4"
            :class="['stroke-neutral-200 dark:stroke-neutral-700']"
          />
          <circle
            v-if="started"
            cx="32" cy="32" :r="RING_RADIUS"
            fill="none" stroke-width="4" stroke-linecap="round"
            :stroke-dasharray="RING_CIRCUMFERENCE"
            :stroke-dashoffset="ringOffset"
            :class="['stroke-primary-500 dark:stroke-primary-400']"
          />
        </svg>
        <!-- Before the first bytes, a short arc turns: the download is asked for and has no size yet. -->
        <svg
          v-if="!started"
          viewBox="0 0 64 64"
          :class="['absolute inset-0 size-full animate-spin animate-duration-1s motion-reduce:animate-none']"
          aria-hidden="true"
        >
          <circle
            cx="32" cy="32" :r="RING_RADIUS"
            fill="none" stroke-width="4" stroke-linecap="round"
            :stroke-dasharray="`${RING_CIRCUMFERENCE * 0.22} ${RING_CIRCUMFERENCE}`"
            :class="['stroke-primary-500 dark:stroke-primary-400']"
          />
        </svg>
        <div :class="['absolute inset-0 flex items-center justify-center']">
          <span
            v-if="started"
            :class="['text-sm font-medium tabular-nums']"
          >
            {{ t('stage.avatar-model-missing.downloading-progress', { percent: shownPercent }) }}
          </span>
          <div
            v-else
            :class="['i-solar:cloud-download-linear size-6 text-primary-500 dark:text-primary-400']"
            aria-hidden="true"
          />
        </div>
      </div>
      <div :class="['text-sm font-medium']">
        {{ t('stage.avatar-model-missing.downloading-title', { name }) }}
      </div>
    </div>
  </div>
</template>
