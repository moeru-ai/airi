<script setup lang="ts">
import type { ApprovalDecision, ApprovalRequest } from '../../../../tools/approval'
import type { ApprovalCall } from './approval-tools'

import { computed, onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { TablerIcon } from '../../../../libs/tabler-icons'
import { approvalOutcomeOf, approvalStates, decideApproval, forgetApproval, holdApproval, keptUnits } from '../../../../tools/approval'
import { useApprovalText } from '../composables/use-approval-text'

/**
 * Tool calls that ask the owner to allow a change, such as sharing memories with every character. They show as this
 * card: a head with the title, one row for each part of the change, and a tray with the decision. The head, its icons,
 * and the tray copy the small cards of a reply, `Card` in `libs/cards/catalog.ts` and `libs/cards/parts/card-tray.vue`.
 *
 * The card knows no kind of change. It shows the request that the tool sent with `requestApproval`:
 * - While the call waits, the request comes from the window that runs the call.
 * - After the call ends, its result keeps the request and the decision, so the card shows them later too.
 * - Before the tool sends a request, and for a request that does not fit, the card shows nothing.
 *
 * The calls of one kind that wait at the same time share one card, so the owner decides once. The owner can leave single
 * units out before approving. Each call gets its own decision, and a call whose units are all left out is rejected.
 */
const props = defineProps<{
  calls: ApprovalCall[]
}>()

const { t } = useI18n()
const { textOf } = useApprovalText()
const KEY = 'stage.chat.reply-approval'

interface CallEntry {
  id: string
  request: ApprovalRequest
  settled: boolean
  /** Undefined for a call that waits, or that the run stopped. */
  decision?: ApprovalDecision
}

/** The calls with a request, from their results, or else from what the window that runs them says. */
const entries = computed(() => props.calls.flatMap((call): CallEntry[] => {
  const outcome = approvalOutcomeOf(call.result)
  if (outcome?.status === 'problems')
    return []
  if (outcome)
    return [{ id: call.toolCallId, request: outcome.request, settled: true, decision: outcome.decision }]
  const state = approvalStates.get(call.toolCallId)
  if (!state)
    return []
  return [{ id: call.toolCallId, request: state.request, settled: state.status === 'settled', decision: state.status === 'settled' ? state.decision : undefined }]
}))

/** The units of every call in order. `request` is the index of the call, and `local` the index in its request. */
const units = computed(() => entries.value.flatMap((entry, request) => entry.request.units.map((unit, local) => ({ request, local, rows: unit.rows }))))
const rows = computed(() => units.value.flatMap((unit, index) => unit.rows.map((row, line) => ({ ...row, unit: index, first: line === 0 }))))
const labels = computed(() => entries.value[0]?.request.labels)

// A state drops once the result of its call reaches the message, so the states do not grow with the session. Until
// then the card holds it, so another window cannot drop it here first.
watch(() => props.calls.map(call => `${call.toolCallId}:${call.result !== undefined}:${approvalStates.has(call.toolCallId)}`).join('\n'), () => {
  for (const call of props.calls) {
    if (call.result === undefined)
      holdApproval(call.toolCallId, true)
    else if (approvalStates.has(call.toolCallId))
      forgetApproval(call.toolCallId)
  }
}, { immediate: true })
onScopeDispose(() => {
  for (const call of props.calls)
    holdApproval(call.toolCallId, false)
})

const settled = computed(() => entries.value.length > 0 && entries.value.every(entry => entry.settled))
/** The run stopped before the owner decided. */
const stopped = computed(() => settled.value && entries.value.some(entry => !entry.decision))
/** The owner pressed a button, and the decisions are on their way. */
const sent = ref(false)
const open = computed(() => entries.value.length > 0 && entries.value.every(entry => !entry.settled) && !sent.value)

const picks = ref<number[]>([])
// Every unit starts kept. A call that joins the card adds its units as kept.
watch(() => units.value.length, (count, before = 0) => {
  picks.value = count > before
    ? [...picks.value, ...Array.from({ length: count - before }, (_, index) => before + index)]
    : picks.value.filter(unit => unit < count)
}, { immediate: true })

/** The units that show as kept: the owner's picks, or after the decisions the units that the owner allowed. */
const kept = computed(() => {
  if (!settled.value)
    return picks.value
  return units.value.flatMap((unit, index) => {
    const entry = entries.value[unit.request]!
    return keptUnits(entry.decision, entry.request.units.length).includes(unit.local) ? [index] : []
  })
})

const result = computed(() => {
  if (stopped.value)
    return t(`${KEY}.result.stopped`)
  const count = kept.value.length
  if (!count)
    return t(`${KEY}.result.rejected`)
  return count < units.value.length ? t(`${KEY}.result.partly`, { count, total: units.value.length }) : t(`${KEY}.result.approved`)
})

function toggle(unit: number) {
  picks.value = picks.value.includes(unit)
    ? picks.value.filter(item => item !== unit)
    : [...picks.value, unit].sort((first, second) => first - second)
}

function decide(approved: boolean) {
  if (!open.value)
    return
  sent.value = true
  entries.value.forEach((entry, request) => {
    const items = units.value.flatMap((unit, index) => unit.request === request && picks.value.includes(index) ? [unit.local] : [])
    decideApproval(entry.id, approved && items.length ? { approved: true, items } : { approved: false })
  })
}
</script>

<template>
  <section
    v-if="labels"
    :aria-label="t(`${KEY}.label`)"
    :class="['w-full overflow-hidden rounded-2xl', 'bg-white shadow-sm dark:bg-neutral-900']"
  >
    <!-- The head of a small card. The shield says that the change waits for the owner. -->
    <div :class="['relative overflow-hidden px-2.5 pb-2 pt-2.5', 'bg-gradient-to-br from-primary-100 to-primary-50 dark:from-primary-900/70 dark:to-primary-950/50']">
      <TablerIcon name="shield" :class="['pointer-events-none absolute -right-2.5 -top-3 -rotate-8 text-[96px] text-primary-500 opacity-[.14]']" />
      <div :class="['relative flex items-center gap-2']">
        <!-- The card is 16px round and the head has 10px padding, so the icon square is 6px round. -->
        <span :class="['size-7 shrink-0 grid place-items-center rounded-md', 'bg-primary-500 text-white']">
          <TablerIcon name="shield" :class="['text-base']" />
        </span>
        <span :class="['min-w-0 truncate text-[13px] font-semibold leading-tight', 'text-neutral-800 dark:text-neutral-50']">{{ t(labels.titleKey, { count: units.length }, units.length) }}</span>
      </div>
    </div>

    <!-- A thin line between the rows keeps the text as wide as the card allows. -->
    <ul :class="['m-0 flex list-none flex-col px-2 py-1']">
      <li
        v-for="(item, index) in rows"
        :key="index"
        :class="[
          'flex items-start gap-2 py-2',
          'border-t border-neutral-200/70 first:border-t-0 dark:border-neutral-700/70',
          'transition-opacity duration-150',
          units.length > 1 && !kept.includes(item.unit) ? 'opacity-45' : '',
        ]"
      >
        <button
          v-if="units.length > 1 && open && item.first"
          type="button"
          role="checkbox"
          :aria-checked="picks.includes(item.unit)"
          :aria-label="t(`${KEY}.keep`)"
          :class="['mt-px shrink-0 grid place-items-center rounded-full outline-none', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
          @click="toggle(item.unit)"
        >
          <span
            aria-hidden="true"
            :class="[
              picks.includes(item.unit) ? 'i-tabler:circle-check-filled text-primary-500' : 'i-tabler:circle text-neutral-300 dark:text-neutral-600',
              'text-base',
            ]"
          />
        </button>
        <span :class="['min-w-0 flex flex-1 flex-col gap-0.5']">
          <span v-if="item.tag" :class="['self-start shrink-0 rounded-md px-1.5 text-[11px] leading-4.5', 'bg-primary-50 text-primary-700 dark:bg-primary-950/55 dark:text-primary-300']">{{ textOf(item.tag) }}</span>
          <span
            v-for="(line, lineIndex) in item.before"
            :key="`before-${lineIndex}`"
            :class="['break-words text-[11px] line-through', 'text-neutral-500 dark:text-neutral-400']"
          >{{ line }}</span>
          <span
            v-if="item.text"
            :class="['break-words text-xs font-medium', 'text-neutral-800 dark:text-neutral-100', item.long ? 'line-clamp-3 whitespace-pre-wrap' : '']"
          >{{ item.text }}</span>
          <span
            v-if="item.body"
            :class="['break-words text-xs whitespace-pre-wrap line-clamp-4', 'text-neutral-700 dark:text-neutral-200']"
          >{{ item.body }}</span>
          <span
            v-for="(line, lineIndex) in item.details"
            :key="`detail-${lineIndex}`"
            :class="['break-words text-[11px]', 'text-neutral-500 dark:text-neutral-400']"
          >{{ textOf(line) }}</span>
        </span>
      </li>
    </ul>

    <!-- The tray of a small card. The card is 16px round and the tray has 10px padding, so its buttons are 6px round. -->
    <div :class="['flex flex-wrap items-center gap-2 px-2.5 pb-2.5 pt-2', 'bg-primary-50/80 dark:bg-primary-950/45']">
      <span v-if="settled" :class="['flex items-center gap-1 text-[11px] font-medium', 'text-neutral-600 dark:text-neutral-300']">
        <span aria-hidden="true" :class="[kept.length ? 'i-tabler:check' : 'i-tabler:x', 'text-xs text-primary-500 dark:text-primary-400']" />
        {{ result }}
      </span>
      <template v-else>
        <button
          type="button"
          :disabled="!open || picks.length === 0"
          :class="[
            'rounded-md px-2.5 py-1 text-xs font-medium outline-none',
            'bg-primary-500 text-white shadow-sm transition-colors duration-150 hover:bg-primary-600',
            'disabled:cursor-default disabled:opacity-50 disabled:hover:bg-primary-500',
            'focus-visible:ring-2 focus-visible:ring-primary-400/60',
          ]"
          @click="decide(true)"
        >
          {{ t(labels.approveKey, { count: picks.length }, picks.length) }}
        </button>
        <button
          type="button"
          :disabled="!open"
          :class="[
            'rounded-md px-2 py-1 text-xs outline-none',
            'text-neutral-600 transition-colors duration-150 hover:bg-white/80 hover:text-neutral-800',
            'dark:text-neutral-300 dark:hover:bg-white/8 dark:hover:text-neutral-100',
            'disabled:cursor-default disabled:opacity-50',
            'focus-visible:ring-2 focus-visible:ring-primary-400/60',
          ]"
          @click="decide(false)"
        >
          {{ t(labels.rejectKey) }}
        </button>
      </template>
    </div>
  </section>
</template>
