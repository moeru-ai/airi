<script setup lang="ts">
import type { BubblePartPlace } from '../../../../libs/bubble-cards'
import type { ChatPartCall } from '../../../../types/chat'

import { Tooltip, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { computedAsync, useMutationObserver, usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { animate, createSpring } from 'animejs'
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import ToolCallPayload from './tool-call-payload.vue'

import { useScrollEdgeFade } from '../../../../composables/use-scroll-edge-fade'
import { cardCallsRepo } from '../../../../database/repos/card-calls.repo'
import { cardPlaceKey } from '../../../../libs/bubble-cards/card-ledger'
import { NO_RUNNING } from '../../../../libs/bubble-cards/script'
import { useLlmToolsStore } from '../../../../stores/ai/chat-llm/tools'
import { useCardRuntimeStore } from '../../../../stores/chat/card-runtime'
import { toolIconOf } from '../../../../tools/icons'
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
const details = computedAsync(() => cardCallsRepo.list(props.place.sessionId, props.calls.map(call => call.id)), [])

/** The values of the arguments on one line, so two calls of one tool read apart. */
function briefOf(args: unknown) {
  if (typeof args !== 'object' || args === null)
    return ''
  return Object.values(args).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' · ')
}

const rows = computed(() => props.calls.map((call, index) => {
  const helper = HELPERS[call.tool]
  const detail = details.value[index]
  return {
    ...call,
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

/** The line says what runs now, or where the run ended and why. */
const line = computed(() => {
  // Scripts run beside each other, so the newest call can be over while an earlier one still runs or waits.
  const last = (running.value && (rows.value.find(row => row.state === 'waiting') ?? rows.value.find(row => row.state === 'running'))) || rows.value.at(-1)
  // A step that ran on trial waits for the owner, and none of its calls does.
  const asks = last?.state === 'done' && Object.values(scripts.value).includes('waiting')
  if (!last)
    return running.value ? { icon: 'i-svg-spinners:ring-resize', text: t('stage.chat.tool-calls.state.executing') } : undefined
  const { name, brief } = last
  if (last.state === 'waiting' || asks)
    return { icon: 'i-tabler:shield', text: last.tool === 'step' ? t('stage.chat.card-run.waiting-step') : t('stage.chat.tool-calls.computer-use.pending'), detail: brief }
  if (running.value || last.state === 'running')
    return { icon: 'i-svg-spinners:ring-resize', text: t('stage.chat.tool-calls.running-one', { name }), detail: brief }
  if (last.state === 'unknown')
    return { icon: 'i-tabler:help', text: t('stage.chat.tool-calls.unknown-one', { name }), detail: brief }
  if (last.state === 'stopped')
    return { icon: 'i-tabler:player-stop', text: t('stage.chat.card-run.stopped', { name }), detail: brief }
  if (last.state === 'error')
    return { icon: 'i-tabler:circle-x', failed: true, text: t('stage.chat.tool-calls.failed-one', { name }), detail: last.detail?.error }
  const names = new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(new Set(rows.value.map(row => row.group)))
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
// A run that goes on keeps its newest call in view, until the reader scrolls up.
let atEnd = true
let top = 0
function toEnd() {
  if (atEnd)
    scroller.value?.scrollTo({ top: scroller.value.scrollHeight })
}
function onScroll() {
  const { scrollHeight, clientHeight, scrollTop } = scroller.value!
  // A scroll event also comes when the list grows, and only a scroll up leaves the end.
  if (scrollHeight - clientHeight - scrollTop < 4)
    atEnd = true
  else if (scrollTop < top)
    atEnd = false
  top = scrollTop
}
watch(scroller, (element) => {
  atEnd = true
  if (element)
    void nextTick(toEnd)
})
const follow = () => running.value && toEnd()
useMutationObserver(list, follow, { childList: true })
useResizeObserver(list, follow)
</script>

<template>
  <!-- The layer goes up behind the card by the radius of the card, so the round corners of the card show it. -->
  <TransitionVertical :duration="edgeDuration">
    <div
      v-if="slots.actions || line"
      v-bind="$attrs"
      :class="[
        'card-run-record', '-mt-4 pt-4', 'rounded-b-2xl', 'transition-colors duration-200',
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
          <span v-if="rows.length" :class="['shrink-0 tabular-nums', 'text-neutral-500 dark:text-neutral-400']">{{ t('stage.chat.card-run.count', { count: rows.length }, rows.length) }}</span>
          <span :class="['i-mingcute:down-line', 'shrink-0 text-xs', 'text-neutral-500 dark:text-neutral-400', 'transition-transform duration-200', open ? 'rotate-180' : '']" aria-hidden="true" />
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
              :class="['relative max-h-72 overflow-y-auto overscroll-contain', 'mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]']"
              :style="fadeStyle"
              @scroll.passive="onScroll"
            >
              <div ref="list" :class="['flex flex-col gap-0.5']">
                <TransitionVertical v-for="row in rows" :key="row.id" :duration="edgeDuration" :appear="!rowsAtOpen.has(row.id)">
                  <div>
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
                        <ToolCallPayload :label="t('stage.chat.tool-calls.arguments')" :payload="row.detail?.args" />
                        <ToolCallPayload v-if="row.detail?.error" :label="t('stage.chat.card-run.error')" :payload="row.detail.error" />
                        <ToolCallPayload v-else :label="t('stage.chat.tool-calls.result')" :payload="row.detail?.result" />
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
