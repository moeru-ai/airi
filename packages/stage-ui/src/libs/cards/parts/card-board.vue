<script setup lang="ts">
import { computed, inject } from 'vue'

import { cardEventsKey } from '../replies'

/**
 * A board of cells for a game. With `lines`, the cells sit on the crossings of lines, as in gomoku. Without it, they are
 * squares, as in tic-tac-toe. A cell holds `black` or `white` for a stone, a short text, or nothing. A press on an empty
 * cell sends `event` with its row and column to the card script.
 */
const props = defineProps<{
  cells: string[][]
  event?: string
  lines?: boolean
}>()

const events = inject(cardEventsKey, undefined)
const pressable = computed(() => Boolean(props.event && events && !events.disabled.value))
const columns = computed(() => Math.max(1, ...props.cells.map(row => row.length)))

function press(row: number, column: number) {
  if (pressable.value && props.event)
    events?.emit(props.event, { row, column })
}
</script>

<template>
  <div
    role="grid"
    :style="{ gridTemplateColumns: `repeat(${columns}, minmax(0, 2rem))` }"
    :class="[
      'grid w-max max-w-full self-start overflow-hidden rounded-lg p-1.5',
      props.lines ? 'bg-amber-200/70 dark:bg-amber-900/40' : 'gap-0.5 bg-neutral-200/70 dark:bg-neutral-700/60',
    ]"
  >
    <template v-for="(row, rowIndex) in props.cells" :key="rowIndex">
      <button
        v-for="(cell, columnIndex) in row"
        :key="columnIndex"
        type="button"
        role="gridcell"
        :aria-label="`${rowIndex + 1}, ${columnIndex + 1}`"
        :disabled="!pressable || cell !== ''"
        :class="[
          'group relative aspect-square min-w-0 border-0 p-0 outline-none',
          props.lines ? 'bg-transparent' : 'rounded-sm bg-white dark:bg-neutral-900',
          'enabled:cursor-pointer disabled:cursor-default',
          'focus-visible:ring-2 focus-visible:ring-primary-400/60',
        ]"
        @click="press(rowIndex, columnIndex)"
      >
        <template v-if="props.lines">
          <span :class="['absolute inset-x-0 top-1/2 h-px', 'bg-amber-900/45 dark:bg-amber-200/30']" aria-hidden="true" />
          <span :class="['absolute inset-y-0 left-1/2 w-px', 'bg-amber-900/45 dark:bg-amber-200/30']" aria-hidden="true" />
        </template>
        <span
          v-if="cell === 'black' || cell === 'white'"
          :class="[
            'absolute inset-[12%] rounded-full shadow-sm',
            cell === 'black' ? 'bg-neutral-900 dark:bg-neutral-950' : 'bg-white ring-1 ring-neutral-300 dark:ring-neutral-500',
          ]"
          aria-hidden="true"
        />
        <span v-else-if="cell" :class="['relative text-sm font-medium', 'text-neutral-800 dark:text-neutral-100']">{{ cell }}</span>
        <span
          v-else
          :class="['absolute inset-[22%] rounded-full opacity-0 transition-opacity duration-150 group-enabled:group-hover:opacity-100', 'bg-neutral-900/15 dark:bg-white/20']"
          aria-hidden="true"
        />
      </button>
    </template>
  </div>
</template>
