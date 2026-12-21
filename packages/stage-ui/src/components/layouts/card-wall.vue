<script setup lang="ts">
import { TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING } from '@proj-airi/ui'
import { useEventListener, usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onMounted, onScopeDispose, provide, ref, shallowRef, useTemplateRef, watch } from 'vue'

import CardWallCell from './card-wall-cell.vue'

import { cardMeasureKey } from '../../libs/cards/parts/card-measure'

/**
 * A wall of cards in columns, as on the Tool Cards and Recipes pages of Settings.
 *
 * Use when:
 * - A page shows many cards of different heights, and each card shows its content without a click.
 *
 * Expects:
 * - `items` holds one stable key for each card, in the order of importance. The slot draws the card of a key at its
 *   final height. Work that the card has to wait for goes into `prepare`.
 * - The page replaces the wall with a new `key` when it shows another set of cards, so the new set starts at the top.
 *
 * The cards go in their order, each into the column that is the lowest then. The place of a card depends only on the
 * cards before it, so the wall draws a card when the view comes near its place, and the cards that show stay where they
 * are. One card draws in each frame, so a scroll goes on while many of them come.
 *
 * The cards stand in a grid of 1px rows. Each card spans its height and the gap below it, so a card that grows pushes
 * only the cards below it in its column.
 */
const props = withDefaults(defineProps<{
  items: readonly string[]
  /**
   * The narrowest column. A preview card reads well at this width.
   * @default 360
   */
  columnMin?: number
  /**
   * The gap between the cards, across and down.
   * @default 12
   */
  gap?: number
  /** Loads what a card needs before it draws, so the card has its final height from its first frame. */
  prepare?: (item: string) => Promise<void> | void
  /** A card that the wall draws up to without a scroll, for example the target of a search. */
  reach?: string
}>(), { columnMin: 360, gap: 12 })

defineSlots<{ default: (props: { item: string }) => unknown }>()

/** A slide of the cards moves an edge as `TransitionVertical` does. */
const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }
/** A new card fades in at its place, on time. */
const FADE_MOTION = { duration: 150, easing: 'linear' }

const reducedMotion = usePreferredReducedMotion()
const wall = useTemplateRef<HTMLElement>('wall')

const drawn = ref<ReadonlySet<string>>(new Set())
const cards = computed(() => props.items.filter(item => drawn.value.has(item)))

const wallWidth = ref(0)
/** As many columns as fit, and no more than there are cards. */
const count = computed(() => Math.max(1, Math.min(props.items.length, Math.floor((wallWidth.value + props.gap) / (props.columnMin + props.gap)))))
const heights = ref<ReadonlyMap<string, number>>(new Map())
const columnOf = shallowRef<ReadonlyMap<string, number>>(new Map())

/** The cards of the wall as they stand now. */
function cardNodes() {
  return [...(wall.value?.querySelectorAll<HTMLElement>(':scope > [data-wall-item]') ?? [])]
}

/** The height of each column, down to the gap below its last card. */
function columnHeights(columns: ReadonlyMap<string, number>) {
  const sums = Array.from<number>({ length: count.value }).fill(0)
  for (const item of cards.value) {
    const column = columns.get(item)
    if (column !== undefined)
      sums[column] = (sums[column] ?? 0) + (heights.value.get(item) ?? 0) + props.gap
  }
  return sums
}

function lowestOf(sums: readonly number[]) {
  return sums.indexOf(Math.min(...sums))
}

/** Raised when the columns change width, so every part of a card whose size follows its width measures again at once. */
const cardMeasures = ref(0)
provide(cardMeasureKey, cardMeasures)

/** Reads the heights of the drawn cards at the width of the columns, after their bodies folded for that width. */
async function measure() {
  await nextTick()
  cardMeasures.value++
  await nextTick()
  heights.value = new Map(cardNodes().map(element => [element.dataset.wallItem ?? '', element.offsetHeight]))
}

/** Whether the view is near the place of the next card: within one window height below the window. */
function nextIsNear() {
  const top = wall.value?.getBoundingClientRect().top ?? 0
  return top + Math.min(...columnHeights(columnOf.value)) < window.innerHeight * 2
}

function nextItem() {
  const next = props.items.find(item => !drawn.value.has(item))
  if (next === undefined || !wallWidth.value)
    return undefined
  const reaches = props.reach !== undefined && !drawn.value.has(props.reach) && props.items.includes(props.reach)
  return reaches || nextIsNear() ? next : undefined
}

let gone = false
onScopeDispose(() => gone = true)

/** Resolves after the page painted the next frame. */
function nextPaint() {
  return new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))
}

async function drawCard(item: string) {
  drawn.value = new Set([...drawn.value, item])
  await measure()
  // A change of the columns in the meantime gave the card its place already.
  if (!columnOf.value.has(item))
    columnOf.value = new Map([...columnOf.value, [item, lowestOf(columnHeights(columnOf.value))]])
  if (reducedMotion.value !== 'reduce')
    cardNodes().find(element => element.dataset.wallItem === item)?.animate([{ opacity: 0 }, { opacity: 1 }], FADE_MOTION)
}

let filling = false

/** Draws the cards that the view is near, one in each frame. */
async function fill() {
  if (filling)
    return
  filling = true
  try {
    for (let item = nextItem(); item !== undefined; item = nextItem()) {
      await props.prepare?.(item)
      await nextPaint()
      // The page closed while the card was prepared.
      if (gone)
        return
      // The page can also drop a card in the meantime, or draw it by another call.
      if (props.items.includes(item) && !drawn.value.has(item))
        await drawCard(item)
    }
  }
  finally {
    filling = false
  }
}

onMounted(() => {
  wallWidth.value = wall.value?.clientWidth ?? 0
  void fill()
})
useResizeObserver(wall, (entries) => {
  wallWidth.value = entries[0]?.contentRect.width ?? wallWidth.value
  void fill()
})
// A scroll does not bubble. The capture hears the scroll of every ancestor of the wall.
useEventListener(window, 'scroll', () => void fill(), { capture: true, passive: true })
watch(() => [props.items, props.reach], () => void fill(), { flush: 'post' })

// The observer follows the cards that the wall holds after each render.
const observed = shallowRef<HTMLElement[]>([])
watch([wall, cards], () => {
  observed.value = cardNodes()
}, { flush: 'post' })
useResizeObserver(observed, (entries) => {
  const next = new Map(heights.value)
  for (const entry of entries) {
    const element = entry.target as HTMLElement
    next.set(element.dataset.wallItem ?? '', element.offsetHeight)
  }
  heights.value = next
  void fill()
})

/** The places of the cards inside the wall, for a move from the old places to the new ones. */
function placesOf() {
  const origin = wall.value?.getBoundingClientRect()
  return new Map(cardNodes().map((element) => {
    const rect = element.getBoundingClientRect()
    return [element.dataset.wallItem ?? '', { x: rect.left - (origin?.left ?? 0), y: rect.top - (origin?.top ?? 0) }]
  }))
}

/** Moves each card from its old place to its new one, from where it shows now. */
function slideFrom(before: ReturnType<typeof placesOf>) {
  if (reducedMotion.value === 'reduce')
    return
  const after = placesOf()
  for (const element of cardNodes()) {
    const from = before.get(element.dataset.wallItem ?? '')
    const to = after.get(element.dataset.wallItem ?? '')
    if (!from || !to || (Math.abs(from.x - to.x) < 0.5 && Math.abs(from.y - to.y) < 0.5))
      continue
    element.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' }], EDGE_MOTION)
  }
}

// Another number of columns places every drawn card again in the same order, and the cards slide to their new places.
watch(count, async (columns) => {
  if (!cards.value.length)
    return
  const before = placesOf()
  // The cards take the new width in the columns that stay, so each one measures at that width before it gets its place.
  columnOf.value = new Map([...columnOf.value].map(([item, column]) => [item, Math.min(column, columns - 1)]))
  await measure()
  const placed = new Map<string, number>()
  for (const item of cards.value)
    placed.set(item, lowestOf(columnHeights(placed)))
  columnOf.value = placed
  await nextTick()
  slideFrom(before)
})

const gridStyle = computed(() => ({
  gridTemplateColumns: `repeat(${count.value}, minmax(0, 1fr))`,
  gridAutoRows: '1px',
  gridAutoFlow: 'row dense',
  columnGap: `${props.gap}px`,
}))

function itemStyle(item: string) {
  return {
    // A card without a column is measured in the first one, before the frame paints.
    gridColumn: `${(columnOf.value.get(item) ?? 0) + 1}`,
    gridRowEnd: `span ${Math.max(1, (heights.value.get(item) ?? 0) + props.gap)}`,
  }
}
</script>

<template>
  <div ref="wall" :class="['grid items-start']" :style="gridStyle">
    <div v-for="card in cards" :key="card" :data-wall-item="card" :style="itemStyle(card)">
      <CardWallCell v-slot="{ item }" :item="card">
        <slot :item="item" />
      </CardWallCell>
    </div>
  </div>
</template>
