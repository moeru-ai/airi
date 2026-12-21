<script setup lang="ts">
import type { HTMLAttributes } from 'vue'

import { useResizeObserver } from '@vueuse/core'
import { computed, inject, onMounted, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { cardEdgeMotionClasses } from '../classes'
import { cardMeasureKey } from './card-measure'

/**
 * A body of a card that shows four lines until the owner shows all of it. Shown in full, it scrolls inside ten lines. Only its bottom edge moves, and an edge that cuts text off fades over one line.
 * A body that is not text, for example a whole card, sets both heights in pixels instead.
 *
 * A body folds only when it hides at least one line, so a body of four lines with its margins never gets a button that
 * shows only a margin.
 */
const props = defineProps<{
  /** The classes of the frame around the body, for example its fill. The frame does not fade with the text. */
  frameClass?: HTMLAttributes['class']
  /** The classes of the body. Its line height sets how tall four lines are. */
  bodyClass?: HTMLAttributes['class']
  /** The height in pixels that a folded body shows, in place of four lines. */
  foldedHeight?: number
  /** The most height in pixels that a body shown in full takes, in place of ten lines. A longer body scrolls inside it. */
  shownHeight?: number
  /** Starts with the body shown in full, for text that the owner reads before a decision. */
  startsOpen?: boolean
}>()

const { t } = useI18n()

/** The lines that the body shows before the owner shows all of it. */
const FOLDED_LINES = 4
/** The most lines that a body shown in full takes. A longer one scrolls inside them. */
const SHOWN_LINES = 10

const body = useTemplateRef<HTMLElement>('body')
/** The content of the body at its own height. The cap of a folded body does not hold it, so it reports when it grows. */
const content = useTemplateRef<HTMLElement>('content')
/** The full height, the line height, and the folded and shown heights of a body that folds, in pixels. */
const fold = ref<{ full: number, line: number, folded: number, shown: number }>()
const open = ref(props.startsOpen)
/** Whether a body shown in full has text above or below its scrolled view. */
const cut = ref<{ top: boolean, bottom: boolean }>()

function measure() {
  const element = body.value
  if (!element)
    return
  const line = Number.parseFloat(getComputedStyle(element).lineHeight)
  const folded = props.foldedHeight ?? line * FOLDED_LINES
  const shown = props.shownHeight ?? line * SHOWN_LINES
  fold.value = line > 0 && element.scrollHeight >= folded + line ? { full: element.scrollHeight, line, folded, shown } : undefined
}
// The first measure runs at mount, so a long body is folded in the first frame that shows it, before a resize reports.
onMounted(measure)
useResizeObserver(content, measure)
// A layout that changes the width of its bodies asks them to measure at once, before a resize reports in the next frame.
const measureRequests = inject(cardMeasureKey, undefined)
if (measureRequests)
  watch(measureRequests, measure, { flush: 'sync' })
watch(() => [props.foldedHeight, props.shownHeight], measure)

const scrolls = computed(() => Boolean(fold.value && open.value && fold.value.full > fold.value.shown))

const style = computed(() => {
  const value = fold.value
  if (!value)
    return undefined
  const edges = open.value ? cut.value ?? { top: false, bottom: value.full > value.shown } : { top: false, bottom: true }
  const mask = `linear-gradient(to bottom, transparent 0, black ${edges.top ? value.line : 0}px, black calc(100% - ${edges.bottom ? value.line : 0}px), transparent 100%)`
  return {
    maxHeight: `${open.value ? Math.min(value.full, value.shown) : value.folded}px`,
    maskImage: mask,
    WebkitMaskImage: mask,
  }
})

function scrolled(event: Event) {
  const element = event.target as HTMLElement
  cut.value = { top: element.scrollTop > 0, bottom: element.scrollTop + element.clientHeight < element.scrollHeight - 1 }
}

function toggle() {
  // The edge moves back up over the folded part, so the view goes back to it while it moves.
  if (open.value)
    body.value?.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  open.value = !open.value
}
</script>

<template>
  <div :class="['flex flex-col gap-1']">
    <div :class="props.frameClass">
      <div
        ref="body"
        :style="style"
        :class="[
          props.bodyClass,
          '[scrollbar-gutter:stable]',
          'transition-[max-height]', cardEdgeMotionClasses,
          scrolls ? 'overflow-y-auto' : 'overflow-hidden',
        ]"
        @scroll="scrolled"
      >
        <div ref="content">
          <slot />
        </div>
      </div>
    </div>
    <button
      v-if="fold"
      type="button"
      :aria-expanded="open"
      :class="[
        'self-start flex items-center gap-1 rounded-lg px-1 py-0.5 text-[11px] outline-none',
        'text-primary-600 transition-colors duration-150 hover:text-primary-700',
        'dark:text-primary-300 dark:hover:text-primary-200',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="toggle"
    >
      <span aria-hidden="true" :class="[open ? 'i-tabler:chevron-up' : 'i-tabler:chevron-down', 'text-xs']" />
      {{ open ? t('stage.chat.card.show-less') : t('stage.chat.card.show-full') }}
    </button>
  </div>
</template>
