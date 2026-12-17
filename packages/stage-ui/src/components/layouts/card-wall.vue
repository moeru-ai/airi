<script setup lang="ts">
import { TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING } from '@proj-airi/ui'
import { usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onMounted, provide, ref, shallowRef, useTemplateRef, watch } from 'vue'

import { cardMeasureKey } from '../../libs/cards/parts/card-measure'
import { arrangeColumns } from '../../utils'

/**
 * A wall of cards in balanced columns, as on the Tool Cards and Recipes pages of Settings.
 *
 * Use when:
 * - A page shows many cards of different heights, and each card shows its content without a click.
 *
 * Expects:
 * - `items` holds one stable key for each card, in the order of importance. The slot draws the card of a key.
 * - The page replaces the wall with a new `key` when it shows another set of cards, so the new set arranges anew.
 *
 * The cards stand in a grid of 1px rows. Each card spans its height and the gap below it in the column that the
 * arrangement gives it, so a card that grows pushes only the cards below it.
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
}>(), { columnMin: 360, gap: 12 })

defineSlots<{ default: (props: { item: string }) => unknown }>()

/** A slide of the cards moves an edge as `TransitionVertical` does. */
const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }

const reducedMotion = usePreferredReducedMotion()
const wall = useTemplateRef<HTMLElement>('wall')

// The width is read once on mount before the first arrangement, so the wall never arranges for a width of 0.
const wallWidth = ref(0)
onMounted(() => wallWidth.value = wall.value?.clientWidth ?? 0)
useResizeObserver(wall, entries => wallWidth.value = entries[0]?.contentRect.width ?? wallWidth.value)
const fits = computed(() => Math.max(1, Math.floor((wallWidth.value + props.gap) / (props.columnMin + props.gap))))
const heights = ref<ReadonlyMap<string, number>>(new Map())
const placement = ref<{ count: number, columnOf: ReadonlyMap<string, number> }>()

/** The cards of the wall as they stand now. */
function cardNodes() {
  return [...(wall.value?.querySelectorAll<HTMLElement>(':scope > [data-wall-item]') ?? [])]
}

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

// The cards arrange when the column count changes, the items change, or a card changes its height. Until the hand
// reaches the wall, a height change, for example a preview that folds, arranges them again. Then no card moves under the hand.
let settling = true
let slides = false

function stopSettling() {
  settling = false
}

/**
 * The height of each card in a column of `count` columns, with the gap below it. A card is taller in a narrower
 * column, so each count is measured at its own width, in place, before the frame paints.
 */
function heightsAt(count: number) {
  const items = cardNodes()
  const width = ((wall.value?.clientWidth ?? 0) - props.gap * (count - 1)) / count
  const widths = items.map(item => item.style.width)
  for (const item of items)
    item.style.width = `${width}px`
  const measured = new Map(items.map(item => [item.dataset.wallItem ?? '', item.offsetHeight + props.gap]))
  items.forEach((item, index) => item.style.width = widths[index] ?? '')
  return measured
}

/** Raised after the columns change width, so every part of a card whose size follows its width measures again at once. */
const cardMeasures = ref(0)
provide(cardMeasureKey, cardMeasures)

/** Arranges the cards once with their heights as they stand. Returns whether the columns changed. */
function arrangeOnce() {
  const items = props.items
  if (!wall.value || cardNodes().length !== items.length)
    return false
  const measured = new Map<number, Map<string, number>>()
  const at = (count: number) => measured.get(count) ?? measured.set(count, heightsAt(count)).get(count) ?? new Map<string, number>()
  const { count, columns } = arrangeColumns(items, fits.value, (item, columnCount) => at(columnCount).get(item) ?? props.gap)
  heights.value = new Map([...at(count)].map(([item, height]) => [item, height - props.gap]))
  const columnOf = new Map(columns.flatMap((column, index) => column.map(item => [item, index] as const)))
  const current = placement.value
  if (current && current.count === count && items.every(item => current.columnOf.get(item) === columnOf.get(item)))
    return false
  placement.value = { count, columnOf }
  return true
}

let placing = false

/**
 * Arranges the cards until the folds of their previews hold still. New columns give the previews new widths, and a
 * preview folds by its height at its width, so after each change the previews measure again and the cards arrange
 * again with the folded heights. Every pass runs before the frame paints, so only the last arrangement shows. A slide
 * starts from the places that showed before and ends at the last arrangement.
 */
async function place() {
  if (placing)
    return
  placing = true
  try {
    const before = placement.value && slides ? placesOf() : undefined
    let changed = false
    // The passes end when the arrangement holds still, after at most one pass for each column count that fits.
    for (let pass = 0; pass <= fits.value && arrangeOnce(); pass++) {
      changed = true
      await nextTick()
      cardMeasures.value++
      await nextTick()
    }
    if (before && changed)
      slideFrom(before)
  }
  finally {
    placing = false
  }
}

/** Puts each new card into the shortest column. The other cards keep their places. */
function placeNew(items: string[]) {
  const current = placement.value
  if (!current)
    return
  const columnHeights = Array.from<number>({ length: current.count }).fill(0)
  for (const [item, column] of current.columnOf)
    columnHeights[column] = (columnHeights[column] ?? 0) + (heights.value.get(item) ?? 0) + props.gap
  const columnOf = new Map(current.columnOf)
  for (const item of items) {
    const shortest = columnHeights.indexOf(Math.min(...columnHeights))
    columnOf.set(item, shortest)
    columnHeights[shortest] = (columnHeights[shortest] ?? 0) + props.gap
  }
  placement.value = { count: current.count, columnOf }
}

// The observer follows the cards that the wall holds after each render.
const observed = shallowRef<HTMLElement[]>([])
watch([wall, () => props.items.join('\n')], () => {
  observed.value = cardNodes()
}, { flush: 'post' })
useResizeObserver(observed, (entries) => {
  const next = new Map(heights.value)
  for (const entry of entries) {
    const element = entry.target as HTMLElement
    next.set(element.dataset.wallItem ?? '', element.offsetHeight)
  }
  heights.value = next
  if (settling)
    void place()
})

// The wall arranges after its first render.
onMounted(() => void nextTick(place))

watch(fits, () => {
  // The first width comes on mount and arranges the cards in place. A later change of the columns slides them.
  if (placement.value)
    slides = true
  void place()
})
// A window that changes width ends the settling, so the cards keep their columns while the window resizes.
watch(wallWidth, (_, previous) => {
  if (previous > 0)
    settling = false
})
watch(() => [...props.items], (items, previous) => {
  if (!settling)
    placeNew(items.filter(item => !previous.includes(item)))
})

const gridStyle = computed(() => placement.value
  ? { gridTemplateColumns: `repeat(${placement.value.count}, minmax(0, 1fr))`, gridAutoRows: '1px', gridAutoFlow: 'row dense', columnGap: `${props.gap}px`, rowGap: '0px' }
  : { gridTemplateColumns: 'minmax(0, 1fr)', columnGap: `${props.gap}px` })

function itemStyle(item: string) {
  const column = placement.value?.columnOf.get(item)
  return column === undefined
    ? undefined
    : { gridColumn: `${column + 1}`, gridRowEnd: `span ${Math.max(1, (heights.value.get(item) ?? 0) + props.gap)}` }
}
</script>

<template>
  <div
    ref="wall"
    :class="['grid items-start']"
    :style="gridStyle"
    @pointerdown.capture="stopSettling"
    @keydown.capture="stopSettling"
    @wheel.passive="stopSettling"
  >
    <div v-for="item in items" :key="item" :data-wall-item="item" :style="itemStyle(item)">
      <slot :item="item" />
    </div>
  </div>
</template>
