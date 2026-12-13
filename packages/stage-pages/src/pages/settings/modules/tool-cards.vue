<script setup lang="ts">
import type { SavedToolCard, ToolCardShape } from '@proj-airi/stage-ui/stores/tool-cards'

import { errorMessageFrom } from '@moeru/std'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { CardBodyFold, cardMeasureKey, CardView } from '@proj-airi/stage-ui/libs/cards'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { toolOfCard, useToolCardsStore } from '@proj-airi/stage-ui/stores/tool-cards'
import { REPLY_CARD_FREQUENCIES } from '@proj-airi/stage-ui/tools/draw-card'
import { TOOL_ICONS, toolIconOf } from '@proj-airi/stage-ui/tools/icons'
import { arrangeColumns } from '@proj-airi/stage-ui/utils'
import { Button, FieldCheckbox, FieldSelect, TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING, TransitionVertical } from '@proj-airi/ui'
import { useElementSize, usePreferredReducedMotion, useResizeObserver, useWindowSize } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { RadioGroupItem, RadioGroupRoot } from 'reka-ui'
import { computed, nextTick, onMounted, provide, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { toolCardSearchKey } from './tool-cards.search'

const { t, locale } = useI18n()
const { trackSettingsChanged } = useAnalytics()
const toolCards = useToolCardsStore()
const { enabled, replyCardsEnabled, replyCardFrequency, askQuestionsEnabled, cards } = storeToRefs(toolCards)

watch(replyCardFrequency, (newValue, previousValue) => {
  if (previousValue === undefined || newValue === previousValue)
    return
  trackSettingsChanged({
    setting_name: 'reply_card_frequency',
    previous_value: previousValue,
    new_value: newValue,
    source: 'settings',
  })
})
const llmTools = useLlmToolsStore()
const reducedMotion = usePreferredReducedMotion()

const KEY = 'settings.pages.modules.tool-cards'
/** The narrowest column of bubbles. A preview card reads well at this width. */
const COLUMN_MIN = 360
/** The gap between the bubbles, across and down. */
const GAP = 12
/** The list motions of the page move an edge as `TransitionVertical` does. */
const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }
/** With reduced motion, the edges of `TransitionVertical` go to their end at once. */
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

const frequencyOptions = computed(() => REPLY_CARD_FREQUENCIES.map(value => ({ value, label: t(`${KEY}.reply-card-frequency-options.${value}`) })))

const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }))

/** The key of a card's place on the page. A new card of the same key takes a new place. */
function rowKeyOf(card: SavedToolCard) {
  return `${card.key}@${card.createdAt}`
}

// A deleted card keeps its place until the page closes, with a line that says what happens next.
const deleted = ref<SavedToolCard[]>([])

const rows = computed(() => {
  const gone = new Set(deleted.value.map(rowKeyOf))
  return [
    ...cards.value.filter(card => !gone.has(rowKeyOf(card))).map(card => ({ card, deleted: false })),
    ...deleted.value.map(card => ({ card, deleted: true })),
  ]
})

/** The tool that the wall shows, or `undefined` for every tool. */
const shownTool = ref<string>()

/**
 * One bubble per tool with its cards, newest first. The bubbles go by the newest card of their tool. A deleted card
 * keeps its place in its bubble, and the count leaves it out.
 */
const allBubbles = computed(() => {
  const byTool = new Map<string, typeof rows.value>()
  for (const row of rows.value)
    byTool.set(toolOfCard(row.card), [...(byTool.get(toolOfCard(row.card)) ?? []), row])
  return [...byTool]
    .map(([tool, toolRows]) => ({
      tool,
      rows: toolRows.toSorted((left, right) => right.card.createdAt - left.card.createdAt),
      newest: Math.max(...toolRows.map(row => row.card.createdAt)),
      count: toolRows.filter(row => !row.deleted).length,
    }))
    .sort((left, right) => right.newest - left.newest || left.tool.localeCompare(right.tool))
})

const bubbles = computed(() => shownTool.value === undefined ? allBubbles.value : allBubbles.value.filter(bubble => bubble.tool === shownTool.value))

// A tool whose last card goes, for example in another window, leaves the filter, and the wall shows every tool again.
watch(allBubbles, (all) => {
  if (shownTool.value !== undefined && !all.some(bubble => bubble.tool === shownTool.value))
    showTool(undefined)
})

// The switch of the tools stays on one row and scrolls sideways when the tools do not fit. An edge that cuts a tool off
// fades over the height of the row, as a long card body fades over one line. The scroll position sets it, with no transition.
const filter = useTemplateRef<HTMLElement>('filter')
const filterEdges = ref({ start: false, end: false, fade: 0 })

function readFilterEdges() {
  const element = filter.value
  if (!element)
    return
  const scrolled = Math.abs(element.scrollLeft)
  filterEdges.value = { start: scrolled > 0, end: scrolled + element.clientWidth < element.scrollWidth - 1, fade: element.clientHeight }
}
useResizeObserver(filter, readFilterEdges)
watch(() => allBubbles.value.length, () => nextTick(readFilterEdges))

const filterMask = computed(() => {
  const { start, end, fade } = filterEdges.value
  const mask = `linear-gradient(to right, transparent 0, black ${start ? fade : 0}px, black calc(100% - ${end ? fade : 0}px), transparent 100%)`
  return { maskImage: mask, WebkitMaskImage: mask }
})

/** The icon that the chat shows on calls of the tool. */
function iconOf(tool: string) {
  if (tool.includes('::'))
    return TOOL_ICONS.mcp
  return toolIconOf(tool, llmTools.tools.findLast(entry => entry.function.name === tool)?.icon)
}

/** The top-level fields of an object, or the kind of any other value. */
function shapeTextOf(shape: ToolCardShape) {
  return shape.kind === 'object' ? shape.fields.join(' · ') : t(`${KEY}.shapes.${shape.kind}`)
}

// The preview draws each card with the latest call of its shape, which the card store keeps apart from the cards. A new
// call changes `usedAt`, so the previews read again.
const latestCalls = shallowRef<ReadonlyMap<string, unknown>>(new Map())
// The bubbles arrange by their heights, and a preview sets most of the height, so the wall shows after the first read.
const previewsRead = ref(false)
watch(() => cards.value.map(card => `${card.key}@${card.createdAt}@${card.usedAt}`).join('\n'), async (_, __, onCleanup) => {
  // A newer read replaces an older one that is still on its way.
  let replaced = false
  onCleanup(() => replaced = true)
  // A preview that fails to read leaves only its card without a preview.
  const calls = await Promise.all(cards.value.map(async card => [card.key, await toolCards.latestCallOf(card).catch((error) => {
    console.warn('[tool-cards] Failed to read the preview of a card:', errorMessageFrom(error))
    return undefined
  })] as const))
  if (replaced)
    return
  latestCalls.value = new Map(calls.filter(([, data]) => data !== undefined))
  previewsRead.value = true
}, { immediate: true })

const shownTemplates = ref<ReadonlySet<string>>(new Set())

function toggleTemplate(key: string) {
  const next = new Set(shownTemplates.value)
  if (!next.delete(key))
    next.add(key)
  shownTemplates.value = next
}

// A long card folds to half of the visible page and shows at most the visible page in full, like a long body of a card.
const root = useTemplateRef<HTMLElement>('root')
const scroller = shallowRef<HTMLElement>()
const { height: scrollerHeight } = useElementSize(scroller)
const { height: windowHeight } = useWindowSize()
const viewHeight = computed(() => scrollerHeight.value || windowHeight.value)

/** The nearest ancestor that scrolls the page. A page that the window scrolls has none. */
function scrollParentOf(element: HTMLElement | null) {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY))
      return node
  }
  return undefined
}
onMounted(() => scroller.value = scrollParentOf(root.value))

// The bubbles stand in a grid of 1px rows, as the settings search results do. Each bubble spans its height and the gap
// below it, in the column that the arrangement gives it, so a bubble that grows pushes only the bubbles below it.
const wall = useTemplateRef<HTMLElement>('wall')
/** The bubbles of the wall as they stand now. The wall is new after each switch of the shown tool, so they are read again. */
function bubbleNodes() {
  return [...(wall.value?.querySelectorAll<HTMLElement>(':scope > section[data-tool]') ?? [])]
}
// The wall is new after each switch of the shown tool, and a new target starts at a width of 0. The page keeps its width.
const { width: wallWidth } = useElementSize(root)
const fits = computed(() => Math.floor((wallWidth.value + GAP) / (COLUMN_MIN + GAP)))
const heights = ref<ReadonlyMap<string, number>>(new Map())
const placement = ref<{ count: number, columnOf: ReadonlyMap<string, number> }>()

/** The places of the bubbles inside the wall, for a move from the old places to the new ones. */
function placesOf() {
  const origin = wall.value?.getBoundingClientRect()
  return new Map(bubbleNodes().map((element) => {
    const rect = element.getBoundingClientRect()
    return [element.dataset.tool ?? '', { x: rect.left - (origin?.left ?? 0), y: rect.top - (origin?.top ?? 0) }]
  }))
}

/** Moves each bubble from its old place to its new one, from where it shows now. */
function slideFrom(before: ReturnType<typeof placesOf>) {
  if (reducedMotion.value === 'reduce')
    return
  const after = placesOf()
  for (const element of bubbleNodes()) {
    const from = before.get(element.dataset.tool ?? '')
    const to = after.get(element.dataset.tool ?? '')
    if (!from || !to || (Math.abs(from.x - to.x) < 0.5 && Math.abs(from.y - to.y) < 0.5))
      continue
    element.animate([{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)` }, { transform: 'none' }], EDGE_MOTION)
  }
}

// The bubbles arrange when the column count changes, the shown tool changes, or the previews are read. Until the hand
// reaches the page, a height change, for example a preview that folds, arranges them again. Then no bubble moves under the hand.
let settling = true
let slides = false

function stopSettling() {
  settling = false
}

/**
 * The height of each bubble in a column of `count` columns, with the gap below it. A card is taller in a narrower
 * column, so each count is measured at its own width, in place, before the frame paints.
 */
function heightsAt(count: number) {
  const items = bubbleNodes()
  const width = ((wall.value?.clientWidth ?? 0) - GAP * (count - 1)) / count
  const widths = items.map(item => item.style.width)
  for (const item of items)
    item.style.width = `${width}px`
  const measured = new Map(items.map(item => [item.dataset.tool ?? '', item.offsetHeight + GAP]))
  items.forEach((item, index) => item.style.width = widths[index] ?? '')
  return measured
}

/** Raised after the columns change width, so every part of a card whose size follows its width measures again at once. */
const cardMeasures = ref(0)
provide(cardMeasureKey, cardMeasures)

/** Arranges the bubbles once with their heights as they stand. Returns whether the columns changed. */
function arrangeOnce() {
  const tools = bubbles.value.map(bubble => bubble.tool)
  if (!wall.value || bubbleNodes().length !== tools.length)
    return false
  const measured = new Map<number, Map<string, number>>()
  const at = (count: number) => measured.get(count) ?? measured.set(count, heightsAt(count)).get(count) ?? new Map<string, number>()
  const { count, columns } = arrangeColumns(tools, fits.value, (tool, columnCount) => at(columnCount).get(tool) ?? GAP)
  heights.value = new Map([...at(count)].map(([tool, height]) => [tool, height - GAP]))
  const columnOf = new Map(columns.flatMap((column, index) => column.map(tool => [tool, index] as const)))
  const current = placement.value
  if (current && current.count === count && tools.every(tool => current.columnOf.get(tool) === columnOf.get(tool)))
    return false
  placement.value = { count, columnOf }
  return true
}

let placing = false

/**
 * Arranges the bubbles until the folds of their previews hold still. New columns give the previews new widths, and a
 * preview folds by its height at its width, so after each change the previews measure again and the bubbles arrange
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

/** Puts each new bubble into the shortest column. The other bubbles keep their places. */
function placeNew(tools: string[]) {
  const current = placement.value
  if (!current)
    return
  const columnHeights = Array.from<number>({ length: current.count }).fill(0)
  for (const [tool, column] of current.columnOf)
    columnHeights[column] = (columnHeights[column] ?? 0) + (heights.value.get(tool) ?? 0) + GAP
  const columnOf = new Map(current.columnOf)
  for (const tool of tools) {
    const shortest = columnHeights.indexOf(Math.min(...columnHeights))
    columnOf.set(tool, shortest)
    columnHeights[shortest] = (columnHeights[shortest] ?? 0) + GAP
  }
  placement.value = { count: current.count, columnOf }
}

// The observer follows the bubbles that the wall holds after each render.
const observed = shallowRef<HTMLElement[]>([])
watch([wall, () => bubbles.value.map(bubble => bubble.tool).join('\n')], () => {
  observed.value = bubbleNodes()
}, { flush: 'post' })
useResizeObserver(observed, (entries) => {
  const next = new Map(heights.value)
  for (const entry of entries) {
    const element = entry.target as HTMLElement
    next.set(element.dataset.tool ?? '', element.offsetHeight)
  }
  heights.value = next
  if (settling)
    void place()
})

// A new wall, for example of another tool, arranges after its first render.
watch(wall, (element) => {
  if (element)
    void nextTick(place)
})

watch(fits, () => {
  slides = true
  void place()
})
// A window that changes width ends the settling, so the bubbles keep their columns while the window resizes.
watch(wallWidth, (_, previous) => {
  if (previous > 0)
    settling = false
})
watch(() => bubbles.value.map(bubble => bubble.tool), (tools, previous) => {
  if (!settling)
    placeNew(tools.filter(tool => !previous.includes(tool)))
})

const gridStyle = computed(() => placement.value
  ? { gridTemplateColumns: `repeat(${placement.value.count}, minmax(0, 1fr))`, gridAutoRows: '1px', gridAutoFlow: 'row dense', columnGap: `${GAP}px`, rowGap: '0px' }
  : { gridTemplateColumns: 'minmax(0, 1fr)', columnGap: `${GAP}px` })

function bubbleStyle(tool: string) {
  const column = placement.value?.columnOf.get(tool)
  return column === undefined
    ? undefined
    : { gridColumn: `${column + 1}`, gridRowEnd: `span ${Math.max(1, (heights.value.get(tool) ?? 0) + GAP)}` }
}

// The bubbles and cards that show when the page opens or the shown tool changes stand still. A card or a bubble that the
// chat adds while the page is open grows in.
const settled = ref<ReadonlySet<string>>(new Set())
watch(shownTool, () => {
  settled.value = new Set(bubbles.value.flatMap(bubble => [bubble.tool, ...bubble.rows.map(row => rowKeyOf(row.card))]))
}, { immediate: true })

/** Shows one tool, or every tool. The wall is replaced in one frame and arranges again. */
function showTool(tool: string | undefined) {
  if (shownTool.value === tool)
    return
  shownTool.value = tool
  placement.value = undefined
  settling = true
  slides = false
}

/** The card gives its place to the line of a deleted card. The bottom edge of the place moves to the height of the line. */
async function remove(card: SavedToolCard, event: MouseEvent) {
  const slot = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('[data-tool-card-row]')
  const from = slot?.offsetHeight
  deleted.value = [...deleted.value, card]
  await nextTick()
  if (slot && from !== undefined && reducedMotion.value !== 'reduce') {
    slot.style.overflow = 'hidden'
    slot.animate([{ height: `${from}px` }, { height: `${slot.offsetHeight}px` }], EDGE_MOTION)
      .finished
      .finally(() => slot.style.overflow = '')
  }
  await toolCards.remove(card.key)
}
</script>

<template>
  <div ref="root" :class="['flex flex-col', 'gap-4']" @pointerdown.capture="stopSettling" @keydown.capture="stopSettling" @wheel.passive="stopSettling">
    <div :class="['flex flex-col gap-4', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900', 'p-4']">
      <FieldCheckbox v-model="enabled" :label="t(`${KEY}.enable`)" :description="t(`${KEY}.enable-description`)" />
      <FieldCheckbox v-model="replyCardsEnabled" :label="t(`${KEY}.reply-cards`)" :description="t(`${KEY}.reply-cards-description`)" />
      <FieldSelect
        v-model="replyCardFrequency"
        :disabled="!replyCardsEnabled"
        :label="t(`${KEY}.reply-card-frequency`)"
        :description="t(`${KEY}.reply-card-frequency-description`)"
        :options="frequencyOptions"
      />
      <FieldCheckbox v-model="askQuestionsEnabled" :label="t(`${KEY}.ask-questions`)" :description="t(`${KEY}.ask-questions-description`)" />
    </div>

    <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t(`${KEY}.page-description`) }}
    </p>

    <template v-if="rows.length">
      <!-- The tools switch with the colors of `SelectTab`, which cannot scroll. One tool needs no switch. -->
      <div v-if="allBubbles.length > 1" :class="['w-fit max-w-full rounded-lg bg-neutral-400/6 p-0.5 dark:bg-neutral-950/70']">
        <div
          ref="filter"
          :style="filterMask"
          :class="['overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]']"
          @scroll="readFilterEdges"
        >
          <RadioGroupRoot
            :model-value="shownTool ?? ''"
            orientation="horizontal"
            :aria-label="t(`${KEY}.title`)"
            :class="['flex w-max gap-0.5']"
            @update:model-value="value => showTool(value ? String(value) : undefined)"
          >
            <RadioGroupItem
              v-for="entry in [{ tool: undefined, count: allBubbles.reduce((sum, bubble) => sum + bubble.count, 0) }, ...allBubbles]"
              :key="entry.tool ?? ''"
              :value="entry.tool ?? ''"
              :class="[
                'shrink-0 rounded-md px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors duration-200',
                shownTool === entry.tool
                  ? 'bg-primary-300/50 text-primary-950 dark:bg-primary-400/50 dark:text-primary-50'
                  : 'cursor-pointer text-neutral-700 hover:bg-primary-300/20 dark:text-neutral-200 dark:hover:bg-primary-400/20',
              ]"
            >
              {{ entry.tool ?? t(`${KEY}.all`) }}<span :class="['ms-1 font-normal opacity-60']">{{ entry.count }}</span>
            </RadioGroupItem>
          </RadioGroupRoot>
        </div>
      </div>

      <div v-if="previewsRead" ref="wall" :key="shownTool ?? ''" :class="['grid items-start']" :style="gridStyle">
        <TransitionVertical v-for="bubble in bubbles" :key="bubble.tool" :duration="edgeDuration" :appear="!settled.has(bubble.tool)">
          <section
            :data-tool="bubble.tool"
            :aria-label="bubble.tool"
            :style="bubbleStyle(bubble.tool)"
            :class="['rounded-xl', 'bg-neutral-100 dark:bg-neutral-800', 'px-3 pt-3']"
          >
            <div :class="['flex items-center gap-1.5', 'pb-2.5', 'text-sm font-medium']">
              <span :class="[iconOf(bubble.tool), 'shrink-0 text-base', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
              <span :class="['min-w-0 truncate']">{{ bubble.tool }}</span>
            </div>

            <TransitionVertical v-for="row in bubble.rows" :key="rowKeyOf(row.card)" :duration="edgeDuration" :appear="!settled.has(rowKeyOf(row.card))">
              <div data-tool-card-row :class="['relative', 'pb-3']">
                <Transition
                  enter-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
                  enter-from-class="opacity-0"
                  leave-active-class="absolute inset-x-0 top-0 transition-opacity duration-150 ease-linear motion-reduce:transition-none"
                  leave-to-class="opacity-0"
                >
                  <p v-if="row.deleted" :key="`${rowKeyOf(row.card)}-deleted`" :class="['py-1', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
                    {{ t(`${KEY}.deleted`, { name: row.card.name ?? toolOfCard(row.card) }) }}
                  </p>
                  <div v-else :key="rowKeyOf(row.card)" :data-settings-search="toolCardSearchKey(row.card.key)">
                    <div :class="['mb-2']">
                      <div :class="['min-h-7 flex items-center gap-2']">
                        <span :class="['min-w-0 flex-1 truncate', 'text-sm', 'text-neutral-800 dark:text-neutral-100']">{{ row.card.name ?? toolOfCard(row.card) }}</span>
                        <Button
                          size="sm"
                          icon="i-mingcute:code-line"
                          :aria-expanded="shownTemplates.has(row.card.key)"
                          :label="shownTemplates.has(row.card.key) ? t(`${KEY}.hide-template`) : t(`${KEY}.show-template`)"
                          @click="toggleTemplate(row.card.key)"
                        />
                        <Button size="sm" icon="i-mingcute:delete-2-line" :label="t(`${KEY}.delete`)" @click="remove(row.card, $event)" />
                      </div>
                      <div :class="['flex items-center gap-3', 'text-[11px]', 'text-neutral-500 dark:text-neutral-400']">
                        <span v-if="row.card.shape" :class="['min-w-0 truncate', row.card.shape.kind === 'object' ? 'font-mono' : '']">{{ shapeTextOf(row.card.shape) }}</span>
                        <span :class="['ms-auto shrink-0']">{{ dateFormat.format(row.card.usedAt) }}</span>
                      </div>
                    </div>

                    <CardBodyFold
                      v-if="latestCalls.has(row.card.key)"
                      :folded-height="Math.round(viewHeight / 2)"
                      :shown-height="viewHeight"
                    >
                      <CardView :program="row.card.program" :data="latestCalls.get(row.card.key)" />
                    </CardBodyFold>

                    <TransitionVertical :duration="edgeDuration">
                      <div v-if="shownTemplates.has(row.card.key)">
                        <div :class="['flex flex-col gap-1.5', 'pt-2']">
                          <p v-if="row.card.description" :class="['text-xs', 'text-neutral-700 dark:text-neutral-300']">
                            {{ row.card.description }}
                          </p>
                          <pre
                            :class="['m-0', 'overflow-x-auto', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'p-3', 'text-xs font-mono', 'whitespace-pre-wrap break-words']"
                          >{{ row.card.program }}</pre>
                        </div>
                      </div>
                    </TransitionVertical>
                  </div>
                </Transition>
              </div>
            </TransitionVertical>
          </section>
        </TransitionVertical>
      </div>
    </template>
    <p v-else :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
      {{ t(`${KEY}.empty`) }}
    </p>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.tool-cards.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
