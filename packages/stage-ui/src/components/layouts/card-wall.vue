<script setup lang="ts">
import { TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING } from '@proj-airi/ui'
import { useEventListener, usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onMounted, onScopeDispose, provide, ref, shallowRef, useTemplateRef, watch } from 'vue'

import CardWallCell from './card-wall-cell.vue'

import { cardMeasureKey } from '../../libs/cards/parts/card-measure'
import { scrollParentOf } from '../../utils/scroll-parent'

/**
 * A wall of cards in columns, as on the Tool Cards and Recipes pages of Settings.
 *
 * Use when:
 * - A page shows many cards of different heights, and each card shows its content without a click.
 *
 * Expects:
 * - `items` holds one stable key for each card, in the order of importance. The slot draws the card of a key at its
 *   final height. Work that the card has to wait for goes into `prepare`.
 *
 * The cards go in their order, each into the column that is the lowest then. The place of a card depends only on the
 * cards before it. The wall draws a card when the view comes near its place, and the cards on screen do not move. Each
 * frame draws cards for a part of its time only, so a scroll goes on while many of them come.
 *
 * A new `subject` replaces the whole list in one frame, once the cards of its first view are drawn. Until then the old
 * list stays. The cards of the old subject stay drawn and hidden, so a way back draws nothing again.
 *
 * A card that comes before others, and another order of the cards, change the places on screen. The old places stay until
 * the new card is drawn. Then the cards slide to their new places.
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
  /** What the list is about, for example the tool that a filter shows. Without it, the wall shows one subject. */
  subject?: string
  /** Loads what a card needs before it draws, so the card has its final height from its first frame. */
  prepare?: (item: string) => Promise<void> | void
  /** A card that the wall draws up to without a scroll, for example the target of a search. */
  reach?: string
}>(), { columnMin: 360, gap: 12 })

defineSlots<{ default: (props: { item: string }) => unknown }>()

/** A slide of the cards moves an edge as `TransitionVertical` does. */
const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }
/** The part of a frame of 60 Hz, in milliseconds, that draws new cards. The rest is for the scroll and the page. */
const DRAW_TIME = 8
/** The time in milliseconds after which the browser counts a task as long, because an input then waits for it. */
const LONG_TASK = 50
/** A new card fades in at its place, on time. */
const FADE_MOTION = { duration: 150, easing: 'linear' }

const reducedMotion = usePreferredReducedMotion()
const wall = useTemplateRef<HTMLElement>('wall')

/** The cards that are rendered. One without a place in a column is hidden. */
const drawn = ref<ReadonlySet<string>>(new Set())
/** The items of the old list, which stay on screen until the first view of the new one is drawn. */
const leaving = shallowRef<readonly string[]>()
const shown = computed(() => leaving.value ?? props.items)

const wallWidth = ref(0)
/** As many columns as fit, and no more than there are cards. */
const count = computed(() => Math.max(1, Math.min(props.items.length, Math.floor((wallWidth.value + props.gap) / (props.columnMin + props.gap)))))
const heights = ref<ReadonlyMap<string, number>>(new Map())
/** The column of each card on screen. */
const columnOf = shallowRef<ReadonlyMap<string, number>>(new Map())
const placed = computed(() => shown.value.filter(item => columnOf.value.has(item)))
const onScreen = computed(() => new Set(placed.value))
/** The rendered cards: the ones on screen in their order, then the hidden ones. */
const cards = computed(() => [...placed.value, ...[...drawn.value].filter(item => !onScreen.value.has(item))])

/** The cards of the wall as they stand now. */
function cardNodes() {
  return [...(wall.value?.querySelectorAll<HTMLElement>(':scope > [data-wall-item]') ?? [])]
}

function lowestOf(sums: readonly number[]) {
  return sums.indexOf(Math.min(...sums))
}

/** The height of each column, down to the gap below its last card. */
function columnHeights(columns: ReadonlyMap<string, number>) {
  const sums = Array.from<number>({ length: count.value }).fill(0)
  for (const [item, column] of columns)
    sums[column] = (sums[column] ?? 0) + (heights.value.get(item) ?? 0) + props.gap
  return sums
}

/** Places drawn cards one after another, each into the column that is the lowest then, below the cards of `columns`. */
function placeBelow(columns: ReadonlyMap<string, number>, items: readonly string[]) {
  const next = new Map(columns)
  const sums = columnHeights(columns)
  for (const item of items) {
    const column = lowestOf(sums)
    next.set(item, column)
    sums[column] = (sums[column] ?? 0) + (heights.value.get(item) ?? 0) + props.gap
  }
  return next
}

/** Places the items from the first one to the first that is not drawn. */
function placeInOrder(items: readonly string[]) {
  const end = items.findIndex(item => !drawn.value.has(item))
  return placeBelow(new Map(), end < 0 ? items : items.slice(0, end))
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

/** The cards of the list that have no place yet, and whether the first one starts above a number of window heights. */
function remaining() {
  const columns = leaving.value ? placeInOrder(props.items) : columnOf.value
  const top = (wall.value?.getBoundingClientRect().top ?? 0) + Math.min(...columnHeights(columns))
  return { items: props.items.filter(item => !columns.has(item)), startsAbove: (windows: number) => top < window.innerHeight * windows }
}

/** The subject of the cards on screen. */
let shownSubject = props.subject

/** Shows the new list when every card of its first view is drawn. */
function takeOver() {
  const rest = remaining()
  if (rest.items.length && rest.startsAbove(1))
    return
  const before = shownSubject === props.subject ? placesOf() : undefined
  const old = placed.value
  const changed = props.items.find((item, index) => item !== old[index])
  columnOf.value = placeInOrder(props.items)
  leaving.value = undefined
  shownSubject = props.subject
  if (before) {
    void nextTick(() => {
      // When the list changes above the view, the browser scrolls with it, and the cards in view stay where they are.
      const viewTop = scrollParentOf(wall.value)?.getBoundingClientRect().top ?? 0
      const change = cardNodes().find(element => element.dataset.wallItem === changed)
      if (change && change.getBoundingClientRect().bottom <= viewTop)
        return
      slideFrom(before)
      fadeIn(props.items.filter(item => !before.has(item)))
    })
  }
}

/** The wall still draws the cards before the one that `reach` names. */
const reaching = computed(() => props.reach !== undefined && props.items.includes(props.reach) && !columnOf.value.has(props.reach))

let gone = false
onScopeDispose(() => gone = true)

/** Resolves after the page painted the next frame. */
function nextPaint() {
  return new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)))
}

/** Renders cards hidden, at the width of a column, and reads their heights. The cards on screen do not move. */
async function draw(next: readonly string[]) {
  await Promise.all(next.map(item => props.prepare?.(item)))
  // The page can delete a card while it is prepared.
  const items = next.filter(item => props.items.includes(item))
  drawn.value = new Set([...drawn.value, ...items])
  // The long bodies of a card fold in the update after its first one.
  await nextTick()
  await nextTick()
  const nodes = new Map(cardNodes().map(element => [element.dataset.wallItem, element]))
  heights.value = new Map([...heights.value, ...items.map(item => [item, nodes.get(item)?.offsetHeight ?? 0] as const)])
}

function fadeIn(items: readonly string[]) {
  if (reducedMotion.value === 'reduce')
    return
  const shownNow = new Set(items)
  cardNodes().filter(element => shownNow.has(element.dataset.wallItem ?? '')).forEach(element => element.animate([{ opacity: 0 }, { opacity: 1 }], FADE_MOTION))
}

/** Shows drawn cards at their places. They fade in. */
async function show(items: readonly string[]) {
  columnOf.value = placeBelow(columnOf.value, items)
  await nextTick()
  fadeIn(items)
}

let filling = false

/** Draws the cards that the view is near: down to one window height below the window. Then it draws down to `reach`. */
async function fill() {
  if (filling || !wallWidth.value)
    return
  filling = true
  try {
    // The page paints before its first card. A new subject draws in the frame that asks for it.
    let frame = drawn.value.size ? performance.now() : Number.NEGATIVE_INFINITY
    const paintWhenDue = async () => {
      if (performance.now() - frame < DRAW_TIME)
        return
      await nextPaint()
      frame = performance.now()
    }

    for (let rest = remaining(); rest.items[0] !== undefined && rest.startsAbove(2); rest = remaining()) {
      const item = rest.items[0]
      await paintWhenDue()
      if (!drawn.value.has(item))
        await draw([item])
      // The page closed while the card was prepared.
      if (gone)
        return
      if (leaving.value)
        takeOver()
      // The page can also delete a card in the meantime, or a change of the columns places it.
      else if (props.items.includes(item) && !columnOf.value.has(item))
        await show([item])
    }

    // A place on screen makes the browser lay out the whole wall, so the cards down to a far target take theirs at once.
    let batch = 1
    while (reaching.value && !leaving.value) {
      const rest = remaining().items
      const way = rest.slice(0, rest.indexOf(props.reach!) + 1)
      const next = way.filter(item => !drawn.value.has(item)).slice(0, batch)
      if (!next.length) {
        await show(way)
        continue
      }
      await nextPaint()
      const start = performance.now()
      await draw(next)
      if (gone)
        return
      // Two times the cards take about two times as long, so the next batch stays shorter than a long task.
      batch = performance.now() - start < LONG_TASK / 2 ? batch * 2 : Math.max(1, Math.floor(batch / 2))
    }
  }
  finally {
    filling = false
  }
}

watch(() => [props.subject, props.items] as const, ([subject, items], [oldSubject, oldItems]) => {
  if (subject !== oldSubject) {
    leaving.value ??= oldItems
    takeOver()
    return
  }
  // An item that the page deleted goes with its card.
  const deleted = new Set(oldItems.filter(item => !items.includes(item)))
  if (deleted.size) {
    drawn.value = new Set([...drawn.value].filter(item => !deleted.has(item)))
    columnOf.value = new Map([...columnOf.value].filter(([item]) => !deleted.has(item)))
  }
  const onWall = (leaving.value ?? oldItems).filter(item => columnOf.value.has(item))
  if (onWall.some((item, index) => item !== items[index])) {
    leaving.value ??= oldItems
    takeOver()
  }
})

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

/** The places of the cards on screen inside the wall, for a move from the old places to the new ones. */
function placesOf() {
  const origin = wall.value?.getBoundingClientRect()
  return new Map(cardNodes().filter(element => !element.inert).map((element) => {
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
  if (!placed.value.length)
    return
  const before = placesOf()
  // The cards take the new width in the columns that stay, so each one measures at that width before it gets its place.
  columnOf.value = new Map([...columnOf.value].map(([item, column]) => [item, Math.min(column, columns - 1)]))
  await measure()
  columnOf.value = placeInOrder(shown.value)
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
  const column = columnOf.value.get(item)
  // A hidden card has the width of a column, so its height is the one that it takes on screen.
  if (column === undefined || !onScreen.value.has(item))
    return { position: 'absolute' as const, visibility: 'hidden' as const, top: 0, left: 0, width: `${(wallWidth.value - props.gap * (count.value - 1)) / count.value}px` }
  return {
    gridColumn: `${column + 1}`,
    gridRowEnd: `span ${Math.max(1, (heights.value.get(item) ?? 0) + props.gap)}`,
  }
}
</script>

<template>
  <!-- The clip keeps a hidden card from making the page longer. Its margin leaves room for the outlines of the cards. -->
  <div ref="wall" :aria-busy="reaching" :class="['relative grid items-start', 'overflow-clip [overflow-clip-margin:8px]']" :style="gridStyle">
    <div v-for="card in cards" :key="card" :data-wall-item="card" :inert="!onScreen.has(card)" :style="itemStyle(card)">
      <CardWallCell v-slot="{ item }" :item="card">
        <slot :item="item" />
      </CardWallCell>
    </div>
  </div>
</template>
