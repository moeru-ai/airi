<script setup lang="ts">
import type { SavedToolCard, ToolCardShape } from '@proj-airi/stage-ui/stores/tool-cards'

import { errorMessageFrom } from '@moeru/std'
import { CardWall } from '@proj-airi/stage-ui/components'
import { useSettingsSearchTarget } from '@proj-airi/stage-ui/composables/use-settings-search'
import { CardBodyFold, CardView } from '@proj-airi/stage-ui/libs/cards'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { toolOfCard, useToolCardsStore } from '@proj-airi/stage-ui/stores/tool-cards'
import { TOOL_ICONS, toolIconOf } from '@proj-airi/stage-ui/tools/icons'
import { Button, FieldCheckbox, TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { RadioGroupItem, RadioGroupRoot } from 'reka-ui'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { usePageViewHeight } from '../../../composables/use-page-view-height'
import { toolCardSearchKey } from './tool-cards.search'

const { t, locale } = useI18n()
const shapeLabels = computed(() => ({
  array: t('settings.pages.modules.tool-cards.shapes.array'),
  string: t('settings.pages.modules.tool-cards.shapes.string'),
  number: t('settings.pages.modules.tool-cards.shapes.number'),
  boolean: t('settings.pages.modules.tool-cards.shapes.boolean'),
}))
const toolCards = useToolCardsStore()
const { enabled, cards } = storeToRefs(toolCards)

const llmTools = useLlmToolsStore()
const reducedMotion = usePreferredReducedMotion()

/** The list motions of the page move an edge as `TransitionVertical` does. */
const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }
/** With reduced motion, the edges of `TransitionVertical` go to their end at once. */
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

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
const shownTools = computed(() => bubbles.value.map(bubble => bubble.tool))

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
  return toolIconOf(tool, llmTools.tools.findLast(entry => entry.name === tool)?.icon)
}

/** The top-level fields of an object, or the kind of any other value. */
function shapeTextOf(shape: ToolCardShape) {
  return shape.kind === 'object' ? shape.fields.join(' · ') : shapeLabels.value[shape.kind]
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
const viewHeight = usePageViewHeight(() => root.value)

// The bubbles and cards that show when the page opens or the shown tool changes stand still. A card or a bubble that the
// chat adds while the page is open grows in.
const settled = ref<ReadonlySet<string>>(new Set())
watch(shownTool, () => {
  settled.value = new Set(bubbles.value.flatMap(bubble => [bubble.tool, ...bubble.rows.map(row => rowKeyOf(row.card))]))
}, { immediate: true })

const searchTarget = useSettingsSearchTarget()
/** The tool of the card that a search result names. The wall draws up to it. */
const searchedTool = computed(() => bubbles.value.find(bubble => bubble.rows.some(row => searchTarget.value.keys.includes(toolCardSearchKey(row.card.key))))?.tool)

/** Shows one tool, or every tool. */
function showTool(tool: string | undefined) {
  shownTool.value = tool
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
  <div ref="root" :class="['flex flex-col', 'gap-4']">
    <div :class="['flex flex-col gap-4', 'rounded-xl', 'bg-neutral-100 dark:bg-neutral-900', 'p-4']">
      <FieldCheckbox v-model="enabled" :label="t('settings.pages.modules.tool-cards.enable')" :description="t('settings.pages.modules.tool-cards.enable-description')" />
    </div>

    <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.tool-cards.page-description') }}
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
            :aria-label="t('settings.pages.modules.tool-cards.title')"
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
              {{ entry.tool ?? t('settings.pages.modules.tool-cards.all') }}<span :class="['ms-1 font-normal opacity-60']">{{ entry.count }}</span>
            </RadioGroupItem>
          </RadioGroupRoot>
        </div>
      </div>

      <CardWall v-if="previewsRead && viewHeight" v-slot="{ item: tool }" :subject="shownTool" :items="shownTools" :reach="searchedTool">
        <TransitionVertical v-for="bubble in allBubbles.filter(entry => entry.tool === tool)" :key="bubble.tool" :duration="edgeDuration" :appear="!settled.has(bubble.tool)">
          <section
            :data-tool="bubble.tool"
            :aria-label="bubble.tool"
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
                    {{ t('settings.pages.modules.tool-cards.deleted', { name: row.card.name ?? toolOfCard(row.card) }) }}
                  </p>
                  <div v-else :key="rowKeyOf(row.card)" :data-settings-search="toolCardSearchKey(row.card.key)">
                    <div :class="['mb-2']">
                      <div :class="['min-h-7 flex items-center gap-2']">
                        <span :class="['min-w-0 flex-1 truncate', 'text-sm', 'text-neutral-800 dark:text-neutral-100']">{{ row.card.name ?? toolOfCard(row.card) }}</span>
                        <Button
                          size="sm"
                          icon="i-mingcute:code-line"
                          :aria-expanded="shownTemplates.has(row.card.key)"
                          :label="shownTemplates.has(row.card.key) ? t('settings.pages.modules.tool-cards.hide-template') : t('settings.pages.modules.tool-cards.show-template')"
                          @click="toggleTemplate(row.card.key)"
                        />
                        <Button size="sm" icon="i-mingcute:delete-2-line" :label="t('settings.pages.modules.tool-cards.delete')" @click="remove(row.card, $event)" />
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
      </CardWall>
    </template>
    <p v-else :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.tool-cards.empty') }}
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
