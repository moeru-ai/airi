<script setup lang="ts">
import { useElementSize, usePreferredReducedMotion } from '@vueuse/core'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { cardEdgeMotionClasses } from '../classes'
import { useCardView } from '../view-state'

type Cell = string | number | boolean | null

/**
 * Rows and columns, written column by column. A table with `shown` rows shows that many first, and a button shows
 * the rest.
 *
 * Showing and hiding the rest moves one thing, the bottom edge of the table: it slides down over the rows and back up
 * over them. The rows stay until the edge has passed them, so none of them vanishes or fades on its own.
 */
const props = defineProps<{
  /** Its place in the card, which names its view (see `useCardView`). */
  place: string
  columns: { label: string, values: Cell[] }[]
  shown?: number
}>()

const { t } = useI18n()

const rowCount = computed(() => Math.max(0, ...props.columns.map(column => column.values.length)))
const expanded = useCardView(props.place, false)
const folds = computed(() => props.shown !== undefined && props.shown > 0 && props.shown < rowCount.value)
const visibleRows = computed(() => folds.value && !expanded.value ? props.shown! : rowCount.value)

const reducedMotion = usePreferredReducedMotion()
const clip = useTemplateRef<HTMLElement>('clip')
const inner = useTemplateRef<HTMLElement>('inner')
const { height: innerHeight } = useElementSize(inner, undefined, { box: 'border-box' })
/** Where the edge stops while the rest of the rows fold away. They leave once it is there. */
const foldEdge = shallowRef<number>()
// The edge always has a height in pixels: the height of the rows, or the fold edge. The chat lets `auto` heights
// animate (`interpolate-size`), so a change between `auto` and pixels would start a second motion.
const clipStyle = computed(() => {
  const height = foldEdge.value ?? innerHeight.value
  return height > 0 ? { height: `${height}px` } : undefined
})

function toggle() {
  // Showing the rest adds the rows under the edge, and the edge follows their height down.
  if (!expanded.value) {
    expanded.value = true
    return
  }
  const element = inner.value
  const row = element?.querySelectorAll<HTMLElement>('tbody tr')[props.shown! - 1]
  // A view can scale the card, for example a card window. The rects have this scale, and the height of the edge does not.
  const box = element?.getBoundingClientRect()
  const edge = box && row ? (row.getBoundingClientRect().bottom - box.top) / box.height * innerHeight.value : undefined
  if (edge === undefined || reducedMotion.value === 'reduce' || Math.abs(edge - innerHeight.value) < 1) {
    expanded.value = false
    return
  }
  foldEdge.value = edge
}

function edgeStopped(event: TransitionEvent) {
  if (event.target !== clip.value || event.propertyName !== 'height' || foldEdge.value === undefined)
    return
  expanded.value = false
}

// The fold edge gives way at the first height of the rows that stay. That height is often the edge, but a scrollbar
// under the rows or columns that wrap anew without the long rows can change it, and the edge then moves the rest.
watch(innerHeight, () => {
  if (foldEdge.value !== undefined && !expanded.value)
    foldEdge.value = undefined
})

// A column of numbers lines up on the right, so its digits line up.
const numeric = computed(() => props.columns.map(column => column.values.every(value => value === null || typeof value === 'number')))

function textOf(value: Cell | undefined) {
  return value === null || value === undefined ? '' : String(value)
}

function cellClasses(index: number) {
  return [
    'px-2 py-1.5 align-top',
    numeric.value[index] ? 'text-right tabular-nums' : 'text-left',
    // The first and the last cell of a row carry its rounded ends, so a tinted row is a pill of the table width.
    index === 0 ? 'rounded-l-lg' : '',
    index === props.columns.length - 1 ? 'rounded-r-lg' : '',
  ]
}
</script>

<template>
  <div :class="['flex flex-col gap-1']">
    <div
      ref="clip"
      :style="clipStyle"
      :class="['overflow-hidden transition-[height]', cardEdgeMotionClasses]"
      @transitionend="edgeStopped"
    >
      <div ref="inner" :class="['overflow-x-auto']">
        <table :class="['w-full border-separate border-spacing-0 text-xs']">
          <thead>
            <tr>
              <th
                v-for="(column, index) in props.columns"
                :key="index"
                :class="[
                  ...cellClasses(index),
                  'whitespace-nowrap text-[11px] font-medium',
                  'bg-primary-50 text-primary-700 dark:bg-primary-950/55 dark:text-primary-300',
                ]"
              >
                {{ column.label }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in visibleRows"
              :key="row"
              :class="[row % 2 === 0 ? 'bg-neutral-50 dark:bg-white/3' : '']"
            >
              <td
                v-for="(column, index) in props.columns"
                :key="index"
                :class="[
                  ...cellClasses(index),
                  index === 0 ? 'font-medium text-neutral-900 dark:text-white' : 'text-neutral-700 dark:text-neutral-200',
                ]"
              >
                {{ textOf(column.values[row - 1]) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <button
      v-if="folds"
      type="button"
      :aria-expanded="expanded"
      :class="[
        'self-start flex items-center gap-1 rounded-lg px-1 py-0.5 text-[11px] outline-none',
        'text-primary-600 transition-colors duration-150 hover:text-primary-700',
        'dark:text-primary-300 dark:hover:text-primary-200',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="toggle"
    >
      <span aria-hidden="true" :class="[expanded ? 'i-tabler:chevron-up' : 'i-tabler:chevron-down', 'text-xs']" />
      {{ expanded ? t('stage.chat.card.show-less') : t('stage.chat.card.show-all', { count: rowCount }) }}
    </button>
  </div>
</template>
