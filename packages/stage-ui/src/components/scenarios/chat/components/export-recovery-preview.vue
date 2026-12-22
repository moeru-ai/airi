<script setup lang="ts">
import type { Drawing } from './drawing-progress'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { summarizeDrawings } from './drawing-progress'

const props = defineProps<{
  steps: readonly Drawing[]
  /** Closing this preview ends the scope of its checks, even if old rows remain. */
  closed?: boolean
}>()

const { t } = useI18n()

const statusLabels = {
  'matched': () => t('stage.chat.export-recovery-preview.state.matched'),
  'waiting': () => t('stage.chat.export-recovery-preview.state.waiting'),
  'stale': () => t('stage.chat.export-recovery-preview.state.stale'),
  'unknown': () => t('stage.chat.export-recovery-preview.state.unknown'),
  'not-sent': () => t('stage.chat.export-recovery-preview.state.not-sent'),
  'mismatch': () => t('stage.chat.export-recovery-preview.state.mismatch'),
  'unavailable': () => t('stage.chat.export-recovery-preview.state.unavailable'),
}

const preview = computed(() => summarizeDrawings(props.steps, props.closed))
const note = computed(() => {
  const summary = preview.value
  if (summary.note === 'closed')
    return t('stage.chat.export-recovery-preview.closed-note')
  if (summary.note === 'matched')
    return t('stage.chat.export-recovery-preview.matched-note')
  if (summary.note === 'waiting')
    return t('stage.chat.export-recovery-preview.waiting-note', { name: summary.name })
  if (summary.note === 'stale')
    return t('stage.chat.export-recovery-preview.stale-note', { name: summary.name })
  return t('stage.chat.export-recovery-preview.unknown-note')
})
</script>

<template>
  <section
    :aria-label="t('stage.chat.export-recovery-preview.title')"
    :class="[
      'w-full max-w-md flex flex-col gap-3 rounded-xl p-4 text-sm',
      'bg-white text-neutral-800 dark:bg-neutral-900 dark:text-neutral-100',
    ]"
  >
    <header :class="['flex flex-wrap items-center justify-between gap-2']">
      <div>
        <span :class="['block text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ t('stage.chat.export-recovery-preview.sample') }}</span>
        <h3 :class="['m-0 mt-1 text-base font-semibold']">
          {{ t('stage.chat.export-recovery-preview.title') }}
        </h3>
      </div>
      <span role="status" :class="['text-sm font-medium tabular-nums', 'text-primary-700 dark:text-primary-200']">
        {{ preview.count === undefined ? t('stage.chat.export-recovery-preview.closed') : t('stage.chat.export-recovery-preview.progress', { count: preview.count, total: preview.rows.length }) }}
      </span>
    </header>
    <ul :class="['m-0 list-none divide-y p-0', 'divide-neutral-200 dark:divide-neutral-700']">
      <li v-for="row in preview.rows" :key="row.name" :class="['flex flex-wrap items-center justify-between gap-2 py-2']">
        <span :class="['flex items-center gap-2 font-medium']">
          <span :class="['i-tabler:file-type-pdf size-4 shrink-0 text-neutral-500 dark:text-neutral-400']" aria-hidden="true" />
          {{ row.name }}
        </span>
        <span
          :class="[
            'flex items-center gap-1.5 text-xs',
            row.status === 'matched' ? 'text-emerald-700 dark:text-emerald-300'
            : row.status === 'unavailable' ? 'text-neutral-500 dark:text-neutral-400'
              : 'text-amber-800 dark:text-amber-300',
          ]"
        >
          <span :class="[row.status === 'matched' ? 'i-tabler:check' : 'i-tabler:minus', 'size-3.5 shrink-0']" aria-hidden="true" />
          {{ statusLabels[row.status]() }}
        </span>
      </li>
    </ul>
    <p :class="['m-0 rounded-lg px-3 py-2 text-xs leading-relaxed', 'bg-neutral-100 dark:bg-neutral-800']">
      {{ note }}
    </p>
  </section>
</template>
