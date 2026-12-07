<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

type Cell = string | number | boolean | null

/**
 * Rows and columns, written column by column. A table with `shown` rows shows that many first, and a button shows
 * the rest.
 */
const props = defineProps<{
  columns: { label: string, values: Cell[] }[]
  shown?: number
}>()

const { t } = useI18n()
const KEY = 'stage.chat.card'

const rowCount = computed(() => Math.max(0, ...props.columns.map(column => column.values.length)))
const expanded = shallowRef(false)
const folds = computed(() => props.shown !== undefined && props.shown > 0 && props.shown < rowCount.value)
const visibleRows = computed(() => folds.value && !expanded.value ? props.shown! : rowCount.value)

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
    <div :class="['overflow-x-auto']">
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
      @click="expanded = !expanded"
    >
      <span aria-hidden="true" :class="[expanded ? 'i-tabler:chevron-up' : 'i-tabler:chevron-down', 'text-xs']" />
      {{ expanded ? t(`${KEY}.show-less`) : t(`${KEY}.show-all`, { count: rowCount }) }}
    </button>
  </div>
</template>
