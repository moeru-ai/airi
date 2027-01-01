<script setup lang="ts">
import type { CardCallDetails } from '../../../../database/repos/card-calls.repo'
import type { BubblePartPlace } from '../../../../libs/bubble-cards'
import type { ChatPartCall } from '../../../../types/chat'

import { Tooltip, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { computedAsync, usePreferredReducedMotion } from '@vueuse/core'
import { animate, createSpring } from 'animejs'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import ToolCallPayload from './tool-call-payload.vue'

import { useScrollEdgeFade } from '../../../../composables/use-scroll-edge-fade'
import { cardCallsRepo } from '../../../../database/repos/card-calls.repo'
import { cardPlaceKey } from '../../../../libs/bubble-cards/card-ledger'
import { NO_RUNNING } from '../../../../libs/bubble-cards/script'
import { useLlmToolsStore } from '../../../../stores/ai/chat-llm/tools'
import { useCardRuntimeStore } from '../../../../stores/chat/card-runtime'
import { NO_DEVICE } from '../../../../stores/chat/card-scripts'
import { toolIconOf } from '../../../../tools/icons'
import { momentLabel } from '../../../../utils'
import { cardActionClasses } from './card-actions'

/**
 * The record of what the scripts of a card ran, which AIRI writes and draws. It has the width of the card, and the card
 * lies on its top edge, so both read as one object. The card draws inside its own clip and never reaches the record, so
 * its recipe cannot claim a call that did not run.
 */
defineOptions({ inheritAttrs: false })

const props = defineProps<{
  calls: readonly ChatPartCall[]
  place: BubblePartPlace & { sessionId: string }
  /** No card lies on the record, for example while the recipe is off. The record then has an edge of its own. */
  alone?: boolean
}>()

const slots = defineSlots<{
  /** The buttons of the card, at the end of the line. Without a run, they sit under the card with no fill. */
  actions: () => unknown
}>()

const { t, locale } = useI18n()
const llmTools = useLlmToolsStore()
const runtime = useCardRuntimeStore()

const home = computed(() => {
  const { sessionId, messageId, partId } = props.place
  return messageId ? { sessionId, messageId, partId } : undefined
})
/** The scripts that run now, also between two calls. */
const scripts = computed(() => (home.value && runtime.running[cardPlaceKey(home.value)]) ?? NO_RUNNING)
const running = computed(() => Object.keys(scripts.value).length > 0)

function stop() {
  const place = home.value
  if (place)
    Object.keys(scripts.value).forEach(name => void runtime.stopScript(place, name))
}

/** The names and the icons of the helpers of the scripts. A tool keeps the name that its server gave it. */
const HELPERS: Readonly<Record<string, { name: () => string, icon: string }>> = {
  ask: { name: () => t('stage.chat.card-run.tools.ask'), icon: 'i-tabler:sparkles' },
  fetch: { name: () => t('stage.chat.card-run.tools.fetch'), icon: 'i-tabler:world' },
  writeFile: { name: () => t('stage.chat.card-run.tools.write-file'), icon: 'i-tabler:file-pencil' },
  readFile: { name: () => t('stage.chat.card-run.tools.read-file'), icon: 'i-tabler:file-text' },
  step: { name: () => t('stage.chat.card-run.tools.step'), icon: 'i-tabler:message-circle' },
  script: { name: () => t('stage.chat.card-run.tools.script'), icon: 'i-tabler:code' },
}

/** What each call sent and got. A call of another device has no details here. */
const details = computedAsync(async () => {
  const ids = props.calls.map(call => call.id)
  const kept = await cardCallsRepo.list(props.place.sessionId, ids)
  return new Map(ids.map((id, index) => [id, kept[index]]))
}, new Map<string, CardCallDetails | null | undefined>())

/** The values of the arguments on one line, so two calls of one tool read apart. */
function briefOf(args: unknown) {
  if (typeof args !== 'object' || args === null)
    return ''
  return Object.values(args).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' · ')
}

const rows = computed(() => props.calls.map((call) => {
  const helper = HELPERS[call.tool]
  const detail = details.value.get(call.id)
  // A card that left the chat and came back, for example after a retry that failed, stored no end of its calls. Only the
  // device that ran a call has its details, and knows whether its script still runs.
  const ended = !running.value && detail && (call.state === 'running' || call.state === 'waiting')
  return {
    ...call,
    ...(ended ? { state: 'stopped' as const } : {}),
    name: helper?.name() ?? call.tool,
    // The server names the group of a tool, and the line of a finished run lists each group once.
    group: helper?.name() ?? call.tool.split('::')[0]!,
    icon: helper?.icon ?? toolIconOf(call.tool, llmTools.tools.findLast(tool => tool.name === call.tool)?.icon),
    brief: briefOf(detail?.args),
    detail,
  }
}))

const stateTexts: Record<ChatPartCall['state'], () => string> = {
  running: () => t('stage.chat.tool-calls.state.executing'),
  waiting: () => t('stage.chat.tool-calls.computer-use.pending'),
  done: () => t('stage.chat.tool-calls.state.done'),
  error: () => t('stage.chat.tool-calls.state.error'),
  stopped: () => t('stage.chat.card-run.state-stopped'),
  unknown: () => t('stage.chat.tool-calls.computer-use.unknown'),
}

/** The calls of the last run. The line and its count tell about this run alone. */
const lastRun = computed(() => rows.value.filter(row => row.run === rows.value.at(-1)!.run))

/** The line says what runs now, or where the run ended and why. */
const line = computed(() => {
  // Calls run beside each other, so the newest one can be over while an earlier one still waits or runs.
  const now = lastRun.value.find(row => row.state === 'waiting') ?? lastRun.value.find(row => row.state === 'running')
  if (now?.state === 'waiting')
    return { icon: 'i-tabler:shield', text: now.tool === 'step' ? t('stage.chat.card-run.waiting-step') : t('stage.chat.tool-calls.computer-use.pending'), detail: now.brief }
  if (now)
    return { icon: 'i-svg-spinners:ring-resize', text: t('stage.chat.tool-calls.running-one', { name: now.name }), detail: now.brief }
  if (running.value)
    return { icon: 'i-svg-spinners:ring-resize', text: t('stage.chat.tool-calls.state.executing') }
  // A call without a known end matters more than the calls after it.
  const last = lastRun.value.find(row => row.state === 'unknown') ?? lastRun.value.at(-1)
  if (!last)
    return undefined
  const { name, brief } = last
  if (last.state === 'unknown')
    return { icon: 'i-tabler:help', text: t('stage.chat.tool-calls.unknown-one', { name }), detail: brief }
  if (last.state === 'stopped')
    return { icon: 'i-tabler:player-stop', text: t('stage.chat.card-run.stopped', { name }), detail: brief }
  // The step fails only when the character gave no answer. Code that failed shows as its own call.
  if (last.state === 'error' && last.tool === 'step')
    return { icon: 'i-tabler:circle-x', failed: true, text: t('stage.chat.card-run.unanswered') }
  if (last.state === 'error' && last.detail?.error === NO_DEVICE)
    return { icon: 'i-tabler:circle-x', failed: true, text: t('stage.chat.card-run.no-device') }
  if (last.state === 'error')
    return { icon: 'i-tabler:circle-x', failed: true, text: t('stage.chat.tool-calls.failed-one', { name }), detail: last.detail?.error }
  const names = new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(new Set(lastRun.value.map(row => row.group)))
  return { icon: 'i-tabler:check', text: t('stage.chat.card-run.called', { names }) }
})

const STATE_DOTS: Partial<Record<ChatPartCall['state'], string>> = { done: 'bg-emerald-500', error: 'bg-red-500' }

const open = ref(false)
const openCalls = ref(new Set<string>())
// The rows that exist when the list opens unfold with it. A call that comes later slides in on its own.
let rowsAtOpen = new Set<string>()
watch(open, value => value && (rowsAtOpen = new Set(props.calls.map(call => call.id))))

function toggleCall(id: string) {
  const next = new Set(openCalls.value)
  if (!next.delete(id))
    next.add(id)
  openCalls.value = next
}

const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)
// The icon lands as a hit of the tool calls in the chat does (see `tool-call-group.vue`).
const POP_SPRING = createSpring({ bounce: 0.55, duration: 380 })
function popIn(el: Element, done: () => void) {
  if (reducedMotion.value === 'reduce')
    return done()
  animate(el as HTMLElement, { scale: { from: 0 }, rotate: { from: -30 }, opacity: { from: 0 }, ease: POP_SPRING, onComplete: () => done() })
}

const scroller = useTemplateRef<HTMLElement>('scroller')
const list = useTemplateRef<HTMLElement>('list')
const fadeStyle = useScrollEdgeFade(scroller, 'y', list)
</script>

<template>
  <!-- The layer goes up behind the card by the radius of the card, so the round corners of the card show it. -->
  <TransitionVertical :duration="edgeDuration">
    <div
      v-if="slots.actions || line"
      v-bind="$attrs"
      :class="[
        'card-run-record', alone ? 'mt-2 rounded-2xl' : '-mt-4 pt-4 rounded-b-2xl', 'transition-colors duration-200',
        line ? 'card-run-record-filled bg-primary-100/70 dark:bg-primary-900/50' : '',
      ]"
    >
      <div :class="['flex items-center justify-end gap-0.5', 'transition-[height,padding] duration-200 motion-reduce:transition-none', line ? 'h-9 pe-1.5' : 'h-7 pt-1']">
        <button
          v-if="line"
          type="button"
          :aria-expanded="open"
          :class="[
            'card-run-line', 'h-full min-w-0 flex flex-1 items-center gap-1.5', 'ps-3.5 text-start text-xs', 'cursor-pointer rounded-lg outline-none',
            'focus-visible:ring-2 focus-visible:ring-primary-400/60 focus-visible:ring-inset',
          ]"
          @click="open = !open"
        >
          <span :class="['size-3.5 shrink-0 flex items-center justify-center']" aria-hidden="true">
            <Transition :css="false" @enter="popIn">
              <span :key="line.icon" :class="[line.icon, 'text-sm', line.failed ? 'text-red-500 dark:text-red-400' : 'text-primary-500 dark:text-primary-300']" />
            </Transition>
          </span>
          <span :class="['min-w-0 flex-1 truncate', 'text-neutral-500 dark:text-neutral-400']" :title="line.detail" aria-live="polite">
            <span :class="['font-medium', 'text-neutral-800 dark:text-neutral-100']">{{ line.text }}</span>
            <span v-if="line.detail" :class="['ms-1.5']">{{ line.detail }}</span>
          </span>
          <span v-if="lastRun.length" :class="['shrink-0 tabular-nums', 'text-neutral-500 dark:text-neutral-400']">{{ t('stage.chat.card-run.count', { count: lastRun.length }, lastRun.length) }}</span>
          <span :class="['i-mingcute:down-line', 'shrink-0 text-xs', 'text-neutral-500 dark:text-neutral-400', 'transition-transform duration-200 motion-reduce:transition-none', open ? 'rotate-180' : '']" aria-hidden="true" />
        </button>
        <Tooltip v-if="running" :label="t('stage.chat.card-run.stop')">
          <button type="button" :aria-label="t('stage.chat.card-run.stop')" :class="cardActionClasses" @click="stop">
            <span :class="['i-mingcute:stop-fill', 'text-xs']" aria-hidden="true" />
          </button>
        </Tooltip>
        <slot name="actions" />
      </div>
      <TransitionVertical :duration="edgeDuration">
        <div v-if="open && line">
          <div :class="['px-2 pb-2']">
            <!-- It is positioned, so the hidden status text of each row scrolls with its row and adds no height to the chat. -->
            <div
              ref="scroller"
              :class="['relative max-h-72 overflow-y-auto', 'mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]']"
              :style="fadeStyle"
            >
              <div ref="list" :class="['flex flex-col gap-0.5']">
                <TransitionVertical v-for="(row, index) in rows" :key="row.id" :duration="edgeDuration" :appear="!rowsAtOpen.has(row.id)">
                  <div>
                    <span v-if="row.run !== rows[index - 1]?.run" :class="['block px-1.5 pb-0.5 pt-1', 'text-[11px] tabular-nums', 'text-neutral-500 dark:text-neutral-400']">{{ momentLabel(row.run, Date.now(), locale) }}</span>
                    <button
                      type="button"
                      :aria-expanded="openCalls.has(row.id)"
                      :title="stateTexts[row.state]()"
                      :class="[
                        'w-full min-w-0 flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-start text-xs',
                        'outline-none transition-colors duration-200',
                        'hover:bg-white/60 dark:hover:bg-primary-950/50',
                        'focus-visible:ring-2 focus-visible:ring-primary-400/60 focus-visible:ring-inset',
                      ]"
                      @click="toggleCall(row.id)"
                    >
                      <span :class="['relative shrink-0 inline-flex']" aria-hidden="true">
                        <span :class="[row.state === 'running' ? 'i-svg-spinners:ring-resize' : row.icon, 'text-sm', 'text-primary-500 dark:text-primary-300']" />
                        <!-- The ring takes the color of the layer, so the dot reads apart from the icon under it. -->
                        <span v-if="STATE_DOTS[row.state]" :class="['absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full', 'ring-1.5 ring-primary-100 dark:ring-primary-900', STATE_DOTS[row.state]]" />
                      </span>
                      <span :class="['min-w-0 flex-1 truncate', 'text-primary-600 dark:text-primary-300']">{{ row.name }}<span v-if="row.brief" :class="['ms-1.5', 'text-neutral-500 dark:text-neutral-400']">{{ row.brief }}</span></span>
                      <!-- A call that is neither done nor failed says so in words. The dot says the other two. -->
                      <span :class="STATE_DOTS[row.state] || row.state === 'running' ? ['sr-only'] : ['shrink-0 text-[11px]', 'text-neutral-500 dark:text-neutral-400']">{{ stateTexts[row.state]() }}</span>
                    </button>
                    <TransitionVertical :duration="edgeDuration">
                      <div v-if="openCalls.has(row.id)" :class="['flex flex-col gap-2 px-1.5 pb-2 pt-1']">
                        <ToolCallPayload in-scroller :label="t('stage.chat.tool-calls.arguments')" :payload="row.detail?.args" />
                        <ToolCallPayload v-if="row.detail?.error" in-scroller :label="t('stage.chat.card-run.error')" :payload="row.detail.error" />
                        <ToolCallPayload v-else in-scroller :label="t('stage.chat.tool-calls.result')" :payload="row.detail?.result" />
                      </div>
                    </TransitionVertical>
                  </div>
                </TransitionVertical>
              </div>
            </div>
          </div>
        </div>
      </TransitionVertical>
    </div>
  </TransitionVertical>
</template>

<style scoped>
/* A hover on the line tints the whole layer, because the layer is what opens. */
.card-run-record-filled:has(> div > .card-run-line:hover) {
  --at-apply: 'bg-primary-100 dark:bg-primary-900/80';
}
</style>
