<script setup lang="ts">
import type { VNodeChild } from 'vue'

import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { computed, useTemplateRef, watch } from 'vue'

import { useScrollStrip } from '../../../composables/use-scroll-strip'
import { useCardView } from '../view-state'
import { DrawnNode } from './drawn-node'
import { useStripIndicator } from './use-strip-indicator'

/**
 * Views of one card under short names, for example today, tomorrow, and this week. Reka gives the tabs their keys and
 * their roles.
 *
 * The views lie side by side in one scrolling row, as the pages of a card. A tab, the keys, and a swipe all scroll the
 * row, so a jump from the first tab to the fourth passes the views between. The white pill follows the scroll frame by
 * frame, so it moves with the views and stops with them, and so does the height of the row.
 */
const props = defineProps<{
  /** Its place in the card, which names its view (see `useCardView`). */
  place: string
  tabs: { label: string, panel: VNodeChild }[]
}>()

// Reka puts its own ref on the child of `TabsList as-child`, so the list is the parent of the marker.
const marker = useTemplateRef<HTMLElement>('marker')
const list = computed(() => marker.value?.parentElement)
const track = useTemplateRef<HTMLElement>('track')
const shown = useCardView(props.place, 0)
const { position, index, height, show, jump } = useScrollStrip(track, () => props.tabs.length, shown)
watch(index, tab => shown.value = tab)
// The view of the card can come after the first frame of the row.
watch(shown, tab => tab === index.value || jump(tab))
const pill = useStripIndicator(list, position)

// The selected tab is the view that the row shows. Picking a tab only scrolls the row.
const current = computed({
  get: () => index.value,
  set: (value: number) => show(value),
})
</script>

<template>
  <TabsRoot v-model="current" :class="['flex flex-col gap-2']">
    <!-- The bar is 8px round with 2px padding, so the pill is 6px round. -->
    <TabsList as-child>
      <div :class="['relative flex gap-0.5 rounded-lg p-0.5', 'bg-neutral-100 dark:bg-white/6']">
        <span ref="marker" aria-hidden="true" :style="pill" :class="['absolute left-0 top-0 rounded-md', 'bg-white shadow-sm dark:bg-neutral-700']" />
        <TabsTrigger
          v-for="(tab, tabIndex) in props.tabs"
          :key="tabIndex"
          :value="tabIndex"
          :class="[
            'relative min-w-0 flex-1 truncate rounded-md px-2 py-1 text-xs outline-none',
            'focus-visible:ring-2 focus-visible:ring-primary-400/60',
            'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100',
            'data-[state=active]:font-medium data-[state=active]:text-neutral-900 dark:data-[state=active]:text-white',
          ]"
        >
          {{ tab.label }}
        </TabsTrigger>
      </div>
    </TabsList>
    <div
      ref="track" :style="{ height }"
      :class="['flex items-start snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]']"
    >
      <div
        v-for="(tab, tabIndex) in props.tabs"
        :key="tabIndex"
        role="tabpanel"
        :aria-label="tab.label"
        :inert="tabIndex !== index"
        :class="['w-full shrink-0 snap-start']"
      >
        <DrawnNode :node="tab.panel" />
      </div>
    </div>
  </TabsRoot>
</template>
