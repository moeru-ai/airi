<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

interface Drawing {
  stepId: typeof drawings[number]
  authorization: 'granted' | 'not_required' | 'denied' | 'pending' | 'unknown'
  dispatch: 'delivered' | 'not_dispatched' | 'unknown'
  result: 'verified' | 'not_verified' | 'not_run' | 'unknown'
  freshness: 'unchanged' | 'changed' | 'dependency_changed' | 'unknown'
}

const props = defineProps<{
  steps: readonly Drawing[]
  /** Closing this preview ends the scope of its checks, even if old rows remain. */
  closed?: boolean
}>()

// A fixed set of drawings for the preview. No tool result or model output feeds this view.
const drawings = ['a', 'b', 'c'] as const

const { t } = useI18n()
const KEY = 'stage.chat.export-recovery-preview'

function statusOf(step: Drawing | undefined) {
  if (props.closed)
    return 'unavailable'
  if (step?.freshness === 'changed' || step?.freshness === 'dependency_changed')
    return 'stale'
  if (step?.freshness !== 'unchanged')
    return 'unknown'
  if (step.dispatch === 'not_dispatched')
    return 'not-sent'
  if (step.dispatch !== 'delivered' || (step.authorization !== 'granted' && step.authorization !== 'not_required'))
    return 'unknown'
  if (step.result === 'verified')
    return 'matched'
  return step.result === 'not_verified' ? 'mismatch' : 'waiting'
}

const rows = computed(() => drawings.map((id) => {
  const matches = props.steps.filter(step => step.stepId === id)
  return { name: `${id.toUpperCase()}.pdf`, status: statusOf(matches.length === 1 ? matches[0] : undefined) }
}))

const count = computed(() => rows.value.filter(row => row.status === 'matched').length)
const note = computed(() => {
  if (props.closed)
    return t(`${KEY}.closed-note`)
  const unresolved = rows.value.filter(row => row.status !== 'matched')
  if (unresolved.length === 0)
    return t(`${KEY}.matched-note`)
  const [row] = unresolved
  if (unresolved.length === 1 && row && (row.status === 'stale' || row.status === 'waiting'))
    return t(`${KEY}.${row.status}-note`, { name: row.name })
  return t(`${KEY}.unknown-note`)
})
</script>

<template>
  <section
    :aria-label="t(`${KEY}.title`)"
    :class="[
      'w-full max-w-md flex flex-col gap-3 rounded-xl p-4 text-sm',
      'bg-white text-neutral-800 dark:bg-neutral-900 dark:text-neutral-100',
    ]"
  >
    <header :class="['flex flex-wrap items-center justify-between gap-2']">
      <div>
        <span :class="['block text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ t(`${KEY}.sample`) }}</span>
        <h3 :class="['m-0 mt-1 text-base font-semibold']">
          {{ t(`${KEY}.title`) }}
        </h3>
      </div>
      <span role="status" :class="['text-sm font-medium tabular-nums', 'text-primary-700 dark:text-primary-200']">
        {{ props.closed ? t(`${KEY}.closed`) : t(`${KEY}.progress`, { count, total: rows.length }) }}
      </span>
    </header>
    <ul :class="['m-0 list-none divide-y p-0', 'divide-neutral-200 dark:divide-neutral-700']">
      <li v-for="row in rows" :key="row.name" :class="['flex flex-wrap items-center justify-between gap-2 py-2']">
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
          {{ t(`${KEY}.state.${row.status}`) }}
        </span>
      </li>
    </ul>
    <p :class="['m-0 rounded-lg px-3 py-2 text-xs leading-relaxed', 'bg-neutral-100 dark:bg-neutral-800']">
      {{ note }}
    </p>
  </section>
</template>
