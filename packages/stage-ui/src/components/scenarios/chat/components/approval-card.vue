<script setup lang="ts">
import type { ApprovalDecision, ApprovalRequest } from '../../../../tools/approval'
import type { ApprovalCall } from './approval-tools'

import { useElementSize, useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onScopeDispose, ref, useId, useTemplateRef, watch } from 'vue'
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

// A body shows four lines. Shown in full, it scrolls inside ten lines, as the chat composer does. Only its bottom edge
// moves, on the curve of the table fold of the small cards. An edge that cuts text off fades over one line.
const list = useTemplateRef<HTMLElement>('list')
const bodies = new Map<string, HTMLElement>()
/** The bodies that are longer than four lines, by `unit:row`, with their full height and their line height in pixels. */
const folds = ref<Record<string, { full: number, line: number }>>({})
const unfolded = ref<string[]>([])
/** Whether an unfolded body has text above or below its scrolled view. */
const cut = ref<Record<string, { top: boolean, bottom: boolean }>>({})

function measure() {
  const next: Record<string, { full: number, line: number }> = {}
  for (const [key, element] of bodies) {
    const line = Number.parseFloat(getComputedStyle(element).lineHeight)
    if (line > 0 && element.scrollHeight > line * 4 + 1)
      next[key] = { full: element.scrollHeight, line }
  }
  folds.value = next
}
useResizeObserver(list, measure)
watch(units, () => nextTick(measure))

function bodyRef(key: string) {
  return (element: unknown) => {
    if (element instanceof HTMLElement)
      bodies.set(key, element)
    else
      bodies.delete(key)
  }
}

function bodyStyle(key: string) {
  const fold = folds.value[key]
  if (!fold)
    return undefined
  const open = unfolded.value.includes(key)
  const edges = open ? cut.value[key] ?? { top: false, bottom: fold.full > fold.line * 10 } : { top: false, bottom: true }
  const mask = `linear-gradient(to bottom, transparent 0, black ${edges.top ? fold.line : 0}px, black calc(100% - ${edges.bottom ? fold.line : 0}px), transparent 100%)`
  return {
    maxHeight: `${open ? Math.min(fold.full, fold.line * 10) : fold.line * 4}px`,
    maskImage: mask,
    WebkitMaskImage: mask,
  }
}

function scrolls(key: string) {
  const fold = folds.value[key]
  return Boolean(fold && unfolded.value.includes(key) && fold.full > fold.line * 10)
}

function bodyScrolled(key: string, event: Event) {
  const element = event.target as HTMLElement
  cut.value = { ...cut.value, [key]: { top: element.scrollTop > 0, bottom: element.scrollTop + element.clientHeight < element.scrollHeight - 1 } }
}

function toggleBody(key: string) {
  if (unfolded.value.includes(key)) {
    // The edge moves back up over the first four lines, so the view goes back to them while it moves.
    bodies.get(key)?.scrollTo({ top: 0, behavior: 'smooth' })
    unfolded.value = unfolded.value.filter(item => item !== key)
    return
  }
  unfolded.value = [...unfolded.value, key]
}

// The tray changes from the buttons to the result line when the owner decides, here or in another window. The bottom
// edge of the card moves to the new height on the same curve, and the two lines cross-fade in place, on time.
const trayInner = useTemplateRef<HTMLElement>('trayInner')
const { height: trayHeight } = useElementSize(trayInner, undefined, { box: 'border-box' })
const trayStyle = computed(() => trayHeight.value > 0 ? { height: `${trayHeight.value}px` } : undefined)

// The subtitle of the head says that the reply waits for the owner. After the decision, its bottom edge moves up on the
// same curve, so the head never jumps, and its line fades on time.
const subtitleInner = useTemplateRef<HTMLElement>('subtitleInner')
const { height: subtitleHeight } = useElementSize(subtitleInner, undefined, { box: 'border-box' })
const subtitleStyle = computed(() => !open.value ? { height: '0px' } : subtitleHeight.value > 0 ? { height: `${subtitleHeight.value}px` } : undefined)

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
        <!-- The title and the subtitle of a small card. -->
        <span :class="['min-w-0 flex flex-col']">
          <span :class="['truncate text-[13px] font-semibold leading-tight', 'text-neutral-800 dark:text-neutral-50']">{{ t(labels.titleKey, { count: units.length }, units.length) }}</span>
          <span :style="subtitleStyle" :class="['block overflow-hidden transition-[height] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none']">
            <span
              ref="subtitleInner"
              :class="[
                'block truncate text-[11px]',
                'text-neutral-500 dark:text-neutral-400',
                'transition-opacity duration-150 ease-linear motion-reduce:transition-none',
                open ? 'opacity-100' : 'opacity-0',
              ]"
            >{{ t(`${KEY}.label`) }}</span>
          </span>
        </span>
      </div>
    </div>

    <!-- One list item for each unit, such as one memory entry or one recipe. A thin line between the units keeps the
      text as wide as the card allows. The rows of one unit stay together without a line. -->
    <ul ref="list" :class="['m-0 flex list-none flex-col px-2 py-1']">
      <li
        v-for="(unit, index) in units"
        :key="index"
        :class="[
          'flex items-start gap-2 py-2',
          units.length > 1 && open ? 'cursor-pointer' : '',
          'border-t border-neutral-200/70 first:border-t-0 dark:border-neutral-700/70',
          'transition-opacity duration-150',
          units.length > 1 && !kept.includes(index) ? 'opacity-45' : '',
        ]"
        @click="pickUnit(index, $event)"
      >
        <button
          v-if="units.length > 1 && open"
          type="button"
          role="checkbox"
          :aria-checked="picks.includes(index)"
          :aria-labelledby="labelOf(index)"
          :class="['mt-px shrink-0 grid place-items-center rounded-full outline-none', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
          @click="toggle(index)"
        >
          <span
            aria-hidden="true"
            :class="[
              picks.includes(index) ? 'i-tabler:circle-check-filled text-primary-500' : 'i-tabler:circle text-neutral-300 dark:text-neutral-600',
              'text-base',
            ]"
          />
        </button>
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
              :class="['break-words text-[11px] line-through', 'text-neutral-500 dark:text-neutral-400']"
            >{{ line }}</span>
            <span v-if="row.text" :id="rowIndex === 0 ? labelOf(index) : undefined" :class="['break-words text-xs font-medium', 'text-neutral-800 dark:text-neutral-100']">{{ row.text }}</span>
            <span v-if="row.meta?.length" :class="['break-words text-[11px]', 'text-neutral-400 dark:text-neutral-500']">{{ row.meta.map(textOf).filter(Boolean).join(' · ') }}</span>
            <span
              v-if="row.body"
              :ref="bodyRef(`${index}:${rowIndex}`)"
              :style="bodyStyle(`${index}:${rowIndex}`)"
              :class="[
                'break-words text-xs whitespace-pre-wrap',
                'text-neutral-700 dark:text-neutral-200',
                'max-h-[4lh] [scrollbar-gutter:stable]',
                'transition-[max-height] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
                scrolls(`${index}:${rowIndex}`) ? 'overflow-y-auto' : 'overflow-hidden',
              ]"
              @scroll="bodyScrolled(`${index}:${rowIndex}`, $event)"
            >{{ row.body }}</span>
            <!-- The button of a long table in a small card. -->
            <button
              v-if="folds[`${index}:${rowIndex}`]"
              type="button"
              :aria-expanded="unfolded.includes(`${index}:${rowIndex}`)"
              :class="[
                'self-start flex items-center gap-1 rounded-lg px-1 py-0.5 text-[11px] outline-none',
                'text-primary-600 transition-colors duration-150 hover:text-primary-700',
                'dark:text-primary-300 dark:hover:text-primary-200',
                'focus-visible:ring-2 focus-visible:ring-primary-400/60',
              ]"
              @click="toggleBody(`${index}:${rowIndex}`)"
            >
              <span aria-hidden="true" :class="[unfolded.includes(`${index}:${rowIndex}`) ? 'i-tabler:chevron-up' : 'i-tabler:chevron-down', 'text-xs']" />
              {{ unfolded.includes(`${index}:${rowIndex}`) ? t('stage.chat.card.show-less') : t(`${KEY}.show-all`) }}
            </button>
            <span
              v-for="(line, lineIndex) in row.details?.map(textOf).filter(Boolean)"
              :key="`detail-${lineIndex}`"
              :class="['break-words text-[11px]', 'text-neutral-500 dark:text-neutral-400']"
            >{{ line }}</span>
          </span>
        </span>
      </li>
    </ul>

    <!-- The tray of a small card. The card is 16px round and the tray has 10px padding, so its buttons are 6px round. -->
    <div :class="['px-2.5 pb-2.5 pt-2', 'bg-primary-50/80 dark:bg-primary-950/45']">
      <!-- The clip leaves room for the focus rings of the buttons. -->
      <div :style="trayStyle" :class="['-m-1 overflow-hidden transition-[height] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none']">
        <div ref="trayInner" :class="['relative p-1']">
          <Transition
            enter-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
            leave-active-class="absolute inset-x-1 top-1 transition-opacity duration-150 ease-linear motion-reduce:transition-none"
            enter-from-class="opacity-0"
            leave-to-class="opacity-0"
          >
            <span v-if="settled" key="result" :class="['flex items-center gap-1 text-[11px] font-medium', 'text-neutral-600 dark:text-neutral-300']">
              <span aria-hidden="true" :class="[kept.length ? 'i-tabler:check' : 'i-tabler:x', 'text-xs text-primary-500 dark:text-primary-400']" />
              {{ result }}
            </span>
            <div v-else key="actions" :class="['flex flex-wrap items-center gap-2']">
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
                  'transition-colors duration-150',
                  'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100',
                  'disabled:cursor-default disabled:opacity-50',
                  'focus-visible:ring-2 focus-visible:ring-primary-400/60',
                ]"
                @click="decide(false)"
              >
                {{ t(labels.rejectKey) }}
              </button>
            </div>
          </Transition>
        </div>
      </div>
    </div>
  </section>
</template>
