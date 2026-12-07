<script setup lang="ts">
import type { VNodeChild } from 'vue'

import { usePreferredReducedMotion } from '@vueuse/core'
import { shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import { DrawnNode } from './drawn-node'

/**
 * Pages that the owner flips one at a time. The pages scroll with snap points, so a swipe, a trackpad, and the buttons
 * all flip them. The row is as tall as the tallest page, so the card does not jump between pages. The pages out of
 * sight are inert, so the keys never reach a link on them.
 */
const props = defineProps<{
  pages: VNodeChild[]
}>()

const { t } = useI18n()
const KEY = 'stage.chat.card'
const reducedMotion = usePreferredReducedMotion()

const track = useTemplateRef<HTMLElement>('track')
const current = shallowRef(0)

function trackScrolled() {
  const element = track.value
  if (element && element.clientWidth > 0)
    current.value = Math.round(element.scrollLeft / element.clientWidth)
}

function show(index: number) {
  const element = track.value
  if (!element)
    return
  const target = Math.min(Math.max(index, 0), props.pages.length - 1)
  element.scrollTo({ left: target * element.clientWidth, behavior: reducedMotion.value === 'reduce' ? 'auto' : 'smooth' })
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
      :class="['flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none]']"
      @scroll.passive="trackScrolled"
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
        :aria-label="t(`${KEY}.previous-page`)"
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
        :aria-label="t(`${KEY}.page`, { current: index + 1, total: props.pages.length })"
        :aria-current="index === current ? 'true' : undefined"
        :class="['h-4 flex items-center justify-center rounded-full px-0.5 outline-none', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
        @click="show(index)"
      >
        <span
          :class="[
            'h-1.5 rounded-full transition-[width,background-color] duration-200 motion-reduce:transition-none',
            index === current ? 'w-4 bg-primary-500 dark:bg-primary-400' : 'w-1.5 bg-neutral-300 dark:bg-neutral-600',
          ]"
        />
      </button>
      <button
        type="button"
        :aria-label="t(`${KEY}.next-page`)"
        :disabled="current === props.pages.length - 1"
        :class="arrowClasses"
        @click="show(current + 1)"
      >
        <span aria-hidden="true" :class="['i-tabler:chevron-right', 'text-sm']" />
      </button>
    </div>
  </div>
</template>
