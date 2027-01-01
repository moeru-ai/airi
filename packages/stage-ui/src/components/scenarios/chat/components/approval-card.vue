<script setup lang="ts">
import type { MemoryApprovalKind } from '../../../../composables/use-analytics'
import type { ApprovalDecision, ApprovalRequest } from '../../../../tools/approval'
import type { ApprovalCall } from './approval-tools'

import { translateMetadata } from '@proj-airi/i18n'
import { useElementSize } from '@vueuse/core'
import { computed, nextTick, onScopeDispose, ref, useId, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import CardBodyFold from '../../../../libs/cards/parts/card-body-fold.vue'
import ChatApprovalActions from './approval-actions.vue'
import ChatApprovalCheck from './approval-check.vue'
import RecipeCardsPreview from './recipe-cards-preview.vue'

import { useAnalytics } from '../../../../composables/use-analytics'
import { cardEdgeMotionClasses, cardHeadClasses, cardIconSquareClasses, cardListLineClasses, cardSurfaceClasses, cardTitleClasses, cardTrayClasses, cardWatermarkClasses } from '../../../../libs/cards/classes'
import { TablerIcon } from '../../../../libs/tabler-icons'
import { approvalOutcomeOf, approvalStates, decideApproval, forgetApproval, holdApproval, keptUnits } from '../../../../tools/approval'
import { useApprovalText } from '../composables/use-approval-text'

/**
 * Tool calls that ask the owner to allow a change, such as sharing memories with every character. They show as this
 * card: a head with the title, one row for each part of the change, and a tray with the decision. The head, its icons,
 * and the tray read the classes of the small cards of a reply in `libs/cards/classes.ts`.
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
const { textOf, paramOf } = useApprovalText()
const { trackMemoryApprovalResolved } = useAnalytics()

const MEMORY_APPROVAL_KINDS: Record<string, MemoryApprovalKind> = {
  'memory-share': 'memory_share',
  'memory-change': 'memory_change',
  'recipe': 'recipe',
}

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

/** The owner asked for changes instead of a yes or a no. */
const changesAsked = computed(() => entries.value.some(entry => entry.decision?.feedback))
const result = computed(() => {
  if (stopped.value)
    return t('stage.chat.reply-approval.result.stopped')
  if (changesAsked.value)
    return t('stage.chat.reply-approval.result.changes')
  const count = kept.value.length
  if (!count)
    return t('stage.chat.reply-approval.result.rejected')
  return count < units.value.length ? t('stage.chat.reply-approval.result.partly', { count, total: units.value.length }) : t('stage.chat.reply-approval.result.approved')
})

// The tray changes from the buttons to the result line when the owner decides, here or in another window. The bottom
// edge of the card moves to the new height on the same curve, and the two lines cross-fade in place, on time.
const trayInner = useTemplateRef<HTMLElement>('trayInner')
const { height: trayHeight } = useElementSize(trayInner, undefined, { box: 'border-box' })
const trayStyle = computed(() => trayHeight.value > 0 ? { height: `${trayHeight.value}px` } : undefined)

// Each checkbox reads its name from the main line of its unit, or from the line that goes when a unit has none.
const labelPrefix = useId()
const labelOf = (unit: number) => `${labelPrefix}-unit-${unit}`

/**
 * A press anywhere on a unit picks it, as on its checkbox. A button inside the unit, such as show all, does its own
 * action, and a press that ends a text selection selects text.
 */
function pickUnit(unit: number, event: MouseEvent) {
  if (units.value.length <= 1 || !open.value)
    return
  if (event.target instanceof Element && event.target.closest('button'))
    return
  if (globalThis.getSelection()?.toString())
    return
  toggle(unit)
}

function toggle(unit: number) {
  picks.value = picks.value.includes(unit)
    ? picks.value.filter(item => item !== unit)
    : [...picks.value, unit].sort((first, second) => first - second)
}

/** Whether the tray holds the field of the changes that the owner asks for. */
const revising = ref(false)
const feedback = ref('')
const feedbackLabel = computed(() => labels.value?.feedbackKey ? translateMetadata(t, labels.value.feedbackKey) : t('stage.chat.reply-approval.revise.placeholder'))
const feedbackInput = useTemplateRef<HTMLTextAreaElement>('feedbackInput')

// A call can ask again in its card, for example whether the code that the owner allowed worked.
watch(() => entries.value.map(entry => entry.request.kind).join('\n'), () => {
  sent.value = false
  feedback.value = ''
})

function startRevising() {
  if (!open.value)
    return
  revising.value = true
  feedback.value ||= entries.value[0]?.request.draft ?? ''
  void nextTick(() => feedbackInput.value?.focus())
}

/** Sends the changes to the call. The change does not happen, and the model asks again with the changes. */
function askChanges() {
  const text = feedback.value.trim()
  if (!open.value || !text)
    return
  sent.value = true
  revising.value = false
  entries.value.forEach(entry => decideApproval(entry.id, { approved: false, feedback: text }))
}

function decide(approved: boolean, always = false) {
  if (!open.value)
    return
  sent.value = true
  const totalUnits = units.value.length
  const keptCount = approved ? picks.value.length : 0
  const approvalKind = MEMORY_APPROVAL_KINDS[entries.value[0]?.request.kind ?? '']
  if (approvalKind) {
    trackMemoryApprovalResolved({
      approval_kind: approvalKind,
      decision: keptCount === 0 ? 'rejected' : keptCount < totalUnits ? 'partially_approved' : 'approved',
      unit_count: totalUnits,
      kept_count: keptCount,
    })
  }
  entries.value.forEach((entry, request) => {
    const items = units.value.flatMap((unit, index) => unit.request === request && picks.value.includes(index) ? [unit.local] : [])
    decideApproval(entry.id, approved && items.length ? { approved: true, items, ...(always ? { always } : {}) } : { approved: false })
  })
}
</script>

<template>
  <section
    v-if="labels"
    :aria-label="t('stage.chat.reply-approval.label')"
    :class="cardSurfaceClasses"
  >
    <!-- The head of a small card. The shield says that the change waits for the owner. -->
    <div :class="cardHeadClasses">
      <TablerIcon name="shield" :class="cardWatermarkClasses" />
      <div :class="['relative flex items-center gap-2']">
        <span :class="cardIconSquareClasses">
          <TablerIcon name="shield" :class="['text-base']" />
        </span>
        <span :class="cardTitleClasses">{{ translateMetadata(t, labels.titleKey, { count: units.length }, units.length) }}</span>
      </div>
    </div>

    <!-- One list item for each unit, such as one memory entry or one recipe. A thin line between the units keeps the
      text as wide as the card allows. The rows of one unit stay together without a line. -->
    <ul :class="['m-0 flex list-none flex-col px-2 py-1']">
      <li
        v-for="(unit, index) in units"
        :key="index"
        :class="[
          'flex items-start gap-2 py-2',
          units.length > 1 && open ? 'cursor-pointer' : '',
          'border-t first:border-t-0', cardListLineClasses,
          'transition-opacity duration-150',
          units.length > 1 && !kept.includes(index) ? 'opacity-50' : '',
        ]"
        @click="pickUnit(index, $event)"
      >
        <ChatApprovalCheck
          v-if="units.length > 1 && open"
          :checked="picks.includes(index)"
          :labelledby="labelOf(index)"
          :class="['mt-px shrink-0 rounded-full']"
          @toggle="toggle(index)"
        />
        <span :class="['min-w-0 flex flex-1 flex-col gap-2']">
          <!-- An inset row is the content of its unit, such as the steps of a recipe. The light fill copies the rows of the
            small cards. -->
          <span
            v-for="(row, rowIndex) in unit.rows"
            :key="rowIndex"
            :class="['min-w-0 flex flex-col gap-0.5', row.inset ? 'rounded-lg px-2.5 py-2 bg-neutral-50 dark:bg-white/4' : '']"
          >
            <span v-if="row.tag && textOf(row.tag)" :class="['self-start shrink-0 rounded-md px-1.5 text-[11px] leading-4.5', 'bg-primary-50 text-primary-700 dark:bg-primary-950/55 dark:text-primary-300']">{{ textOf(row.tag) }}</span>
            <span
              v-for="(line, lineIndex) in row.before"
              :id="rowIndex === 0 && !row.text && lineIndex === 0 ? labelOf(index) : undefined"
              :key="`before-${lineIndex}`"
              :class="['break-words text-[11px] whitespace-pre-wrap line-through', 'text-neutral-500 dark:text-neutral-400']"
            >{{ line }}</span>
            <!-- The main line, such as a command with a script in it, says what the owner approves, so it starts open until the
              decision. A long one scrolls inside its height, so the card never fills the chat. -->
            <CardBodyFold v-if="row.text" :starts-open="!settled" :body-class="['break-words text-xs font-medium whitespace-pre-wrap', 'text-neutral-800 dark:text-neutral-100']">
              <span :id="rowIndex === 0 ? labelOf(index) : undefined">{{ row.text }}</span>
            </CardBodyFold>
            <span v-if="row.meta?.length" :class="['break-words text-[11px]', 'text-neutral-400 dark:text-neutral-500']">{{ row.meta.map(textOf).filter(Boolean).join(' · ') }}</span>
            <CardBodyFold
              v-if="row.body"
              :body-class="['break-words text-xs whitespace-pre-wrap', 'text-neutral-700 dark:text-neutral-200']"
            >{{ row.body }}</CardBodyFold>
            <!-- Each label sits light beside its value, in the columns of the table of the small cards. A long list folds
              like a body. -->
            <CardBodyFold v-if="row.fields?.length" :body-class="['text-[11px] leading-4']">
              <dl :class="['m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3']">
                <template v-for="(field, fieldIndex) in row.fields" :key="fieldIndex">
                  <dt :class="['whitespace-nowrap', 'text-neutral-400 dark:text-neutral-500']">
                    {{ textOf(field.label) }}
                  </dt>
                  <dd :class="['m-0 break-all', 'text-neutral-700 dark:text-neutral-200']">
                    {{ paramOf(field.value) }}
                  </dd>
                </template>
              </dl>
            </CardBodyFold>
            <span
              v-for="(line, lineIndex) in row.details?.map(textOf).filter(Boolean)"
              :key="`detail-${lineIndex}`"
              :class="['break-words text-[11px]', 'text-neutral-500 dark:text-neutral-400']"
            >{{ line }}</span>
            <!-- A loss that the approval cannot undo, in red, so the owner reads it before deciding. -->
            <span v-if="row.warning && textOf(row.warning)" role="alert" :class="['flex items-start gap-1 break-words text-[11px] font-medium', 'text-red-600 dark:text-red-400']">
              <TablerIcon name="alert-triangle" :class="['mt-px shrink-0 text-xs']" />
              <span>{{ textOf(row.warning) }}</span>
            </span>
            <!-- The cards of the request draw their examples. While the card waits, the owner can try them. -->
            <RecipeCardsPreview v-if="row.cards" :source="{ ...row.cards, shown: row.cards.version ?? 'unknown', waits: !entries[unit.request]?.settled }" :interactive="open" />
          </span>
        </span>
      </li>
    </ul>

    <div :class="cardTrayClasses">
      <!-- The clip leaves room for the focus rings of the buttons. -->
      <div :style="trayStyle" :class="['-m-1 overflow-hidden transition-[height]', cardEdgeMotionClasses]">
        <div ref="trayInner" :class="['relative p-1']">
          <Transition
            enter-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
            leave-active-class="absolute inset-x-1 top-1 transition-opacity duration-150 ease-linear motion-reduce:transition-none"
            enter-from-class="opacity-0"
            leave-to-class="opacity-0"
          >
            <span v-if="settled" key="result" :class="['flex items-center gap-1 text-[11px] font-medium', 'text-neutral-600 dark:text-neutral-300']">
              <span aria-hidden="true" :class="[changesAsked ? 'i-tabler:pencil' : kept.length ? 'i-tabler:check' : 'i-tabler:x', 'text-xs text-primary-500 dark:text-primary-400']" />
              {{ result }}
            </span>
            <form v-else-if="revising" key="revise" :class="['flex flex-col gap-2']" @submit.prevent="askChanges">
              <textarea
                ref="feedbackInput"
                v-model="feedback"
                rows="2"
                :placeholder="feedbackLabel"
                :aria-label="feedbackLabel"
                :class="[
                  'w-full resize-none rounded-md px-2 py-1.5 text-xs outline-none',
                  'bg-white text-neutral-800 shadow-sm dark:bg-neutral-800 dark:text-neutral-100 dark:shadow-none',
                  'focus-visible:ring-2 focus-visible:ring-primary-400/60',
                ]"
                @keydown.enter.exact.prevent="askChanges"
                @keydown.esc.prevent="revising = false"
              />
              <div :class="['flex items-center justify-end gap-2']">
                <button
                  type="button"
                  :class="['rounded-md px-2 py-1 text-xs outline-none', 'text-neutral-500 transition-colors duration-150 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
                  @click="revising = false"
                >
                  {{ t('stage.chat.reply-approval.revise.cancel') }}
                </button>
                <button
                  type="submit"
                  :disabled="!feedback.trim()"
                  :class="['rounded-md px-2.5 py-1 text-xs font-medium outline-none', 'bg-primary-500 text-white shadow-sm transition-colors duration-150 hover:bg-primary-600', 'disabled:cursor-default disabled:opacity-50 disabled:hover:bg-primary-500', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
                >
                  {{ t('stage.chat.reply-approval.revise.send') }}
                </button>
              </div>
            </form>
            <ChatApprovalActions
              v-else
              key="actions"
              :approve-label="translateMetadata(t, labels.approveKey, { count: picks.length }, picks.length)"
              :reject-label="translateMetadata(t, labels.rejectKey)"
              :revise-label="labels.reviseKey && units.length === 1 ? translateMetadata(t, labels.reviseKey) : undefined"
              :always-label="labels.alwaysKey ? translateMetadata(t, labels.alwaysKey) : undefined"
              :approve-disabled="picks.length === 0"
              :disabled="!open"
              @approve="decide(true)"
              @always="decide(true, true)"
              @reject="decide(false)"
              @revise="startRevising"
            />
          </Transition>
        </div>
      </div>
    </div>
  </section>
</template>
