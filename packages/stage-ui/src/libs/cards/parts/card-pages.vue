<script setup lang="ts">
import type { VNodeChild } from 'vue'

import { useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useScrollStrip } from '../../../composables/use-scroll-strip'
import { useCardView } from '../view-state'
import { DrawnNode } from './drawn-node'

/**
 * Pages that the owner flips one at a time. The pages scroll with snap points, so a swipe, a trackpad, and the buttons
 * all flip them. The pages out of sight are inert, so the keys never reach a link on them.
 *
 * The height of the row and the dot of a page follow the scroll frame by frame, so they move with the pages and not on
 * a motion of their own.
 */
const props = defineProps<{
  /** Its place in the card, which names its view (see `useCardView`). */
  place: string
  pages: VNodeChild[]
}>()

const { t } = useI18n()
const track = useTemplateRef<HTMLElement>('track')
const shown = useCardView(props.place, 0)
const { position, index: current, height, show, jump } = useScrollStrip(track, () => props.pages.length, shown)
watch(current, page => shown.value = page)
// The view of the card can come after the first frame of the row.
watch(shown, page => page === current.value || jump(page))

/** A dot is 6px, and 16px for the page in view. Between two pages, both dots share the 10px by the scroll. */
function dotWidth(index: number) {
  return `${6 + 10 * Math.max(0, 1 - Math.abs(position.value - index))}px`
}

const arrowClasses = [
  'size-6 shrink-0 inline-flex items-center justify-center rounded-full outline-none',
  'text-neutral-500 transition-colors duration-150 hover:bg-primary-50 hover:text-primary-600',
  'dark:text-neutral-400 dark:hover:bg-primary-950/60 dark:hover:text-primary-300',
  'disabled:pointer-events-none disabled:opacity-30',
  'focus-visible:ring-2 focus-visible:ring-primary-400/60',
]
</script>

<template>
  <div :class="['flex flex-col gap-1.5']">
    <div
      ref="track"
      :style="{ height }"
      :class="['flex items-start snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]']"
    >
      <div
        v-for="(page, index) in props.pages"
        :key="index"
        :inert="index !== current"
        :class="['w-full shrink-0 snap-start']"
      >
        <DrawnNode :node="page" />
      </div>
    </div>
    <div :class="['flex items-center justify-center gap-1']">
      <button
        type="button"
        :aria-label="t('stage.chat.card.previous-page')"
        :disabled="current === 0"
        :class="arrowClasses"
        @click="show(current - 1)"
      >
        <span aria-hidden="true" :class="['i-tabler:chevron-left', 'text-sm']" />
      </button>
      <button
        v-for="(_, index) in props.pages"
        :key="index"
        type="button"
        :aria-label="t('stage.chat.card.page', { current: index + 1, total: props.pages.length })"
        :aria-current="index === current ? 'true' : undefined"
        :class="['h-4 flex items-center justify-center rounded-full px-0.5 outline-none', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
        @click="show(index)"
      >
        <span
          :style="{ width: dotWidth(index) }"
          :class="['h-1.5 rounded-full', index === current ? 'bg-primary-500 dark:bg-primary-400' : 'bg-neutral-300 dark:bg-neutral-600']"
        />
      </button>
      <button
        type="button"
        :aria-label="t('stage.chat.card.next-page')"
        :disabled="current === props.pages.length - 1"
        :class="arrowClasses"
        @click="show(current + 1)"
      >
        <span aria-hidden="true" :class="['i-tabler:chevron-right', 'text-sm']" />
      </button>
    </div>
  </div>
</template>
