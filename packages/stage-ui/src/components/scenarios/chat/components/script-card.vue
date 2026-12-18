<script setup lang="ts">
import type { BubbleCardOwner, BubblePart } from '../../../../libs/bubble-cards'
import type { CardLedger, CardPlace } from '../../../../libs/bubble-cards/card-ledger'
import type { CardDispatchResult, CardHandEffects, CardHeldUse, CardPartHost } from '../../../../libs/bubble-cards/part-runtime'
import type { CardEvent, CardScript } from '../../../../libs/bubble-cards/script'
import type { CardEventPhase } from './card-node-view'

import { Button, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { useFileDialog, usePreferredReducedMotion } from '@vueuse/core'
import { millisecondsInMinute, millisecondsInSecond } from 'date-fns/constants'
import { nanoid } from 'nanoid'
import { computed, inject, onBeforeUnmount, shallowRef, toRaw, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import CardNodeView from './card-node-view'

import { useDownload } from '../../../../composables/download'
import { useCardTimerLabels } from '../../../../composables/use-card-timer-labels'
import { useBubbleCardContext } from '../../../../libs/bubble-cards'
import { CARD_READ_LIMIT_BYTES, fetchForCard } from '../../../../libs/bubble-cards/card-fetch'
import { addQuestion, answerQuestion, applyTimers, shownQuestions, sourceOf, workAlive } from '../../../../libs/bubble-cards/card-ledger'
import { readCardNode } from '../../../../libs/bubble-cards/card-node'
import { CardTimerClock } from '../../../../libs/bubble-cards/card-timers'
import { CardPartRuntime, heldUseOf, livePartOf, timerEvent } from '../../../../libs/bubble-cards/part-runtime'
import { useCardAsk } from '../../../../stores/chat/card-ask'
import { cardNoticeSource, cardPlaceKey, useCardRuntimeStore } from '../../../../stores/chat/card-runtime'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useRecipesStore } from '../../../../stores/recipes'
import { storedOfCard } from '../card-stored'
import { chatOwnerSendKey } from '../composables/use-reply-actions'

/**
 * A part that a card script draws. The view draws the elements of the script and sends the events of the hand. The
 * runtime of the part runs them, see "Every change of a part goes through its card" in
 * `docs/ai/adr/2026-12-15-bubble-cards.md`:
 * - In the chat, the runtime of the session owns the part, so its wakes and its asks go on while the view is gone.
 * - In a preview, the view owns a runtime of its own, which keeps the state in the preview and sends nothing.
 */
const props = defineProps<{
  part: BubblePart
  script: CardScript
  /** The name of the card in the `cards` of the module. Without it, the card sits at the top of the module. */
  card?: string
  /** Who brought the card. The recipe of a card gives its capabilities and the steps for an ask. */
  owner?: BubbleCardOwner
}>()

const { t } = useI18n()
const context = useBubbleCardContext()
const runtimeStore = useCardRuntimeStore()
const sessions = useChatSessionStore()
const recipes = useRecipesStore()
const ownerSend = inject(chatOwnerSendKey, undefined)

const recipe = computed(() => {
  const owner = props.owner
  return owner?.type === 'recipe' ? recipes.recipes.find(entry => entry.id === owner.id) : undefined
})

/** Where the part sits in the chat. A preview and a reply that still streams have no place, as the chat stores neither. */
const place = computed(() => {
  const { sessionId, messageId } = context.place.value
  return !context.preview && messageId ? { sessionId, messageId, partId: props.part.id, kind: props.part.kind } : undefined
})

/** The icon of the question of each capability, in the icons of the cards. */
const HELD_ICONS: Record<CardHeldUse['kind'], string> = { model: 'i-tabler:sparkles', network: 'i-tabler:world', timers: 'i-tabler:alarm' }

// The question and the note below a card open and close on their bottom edge, as the rows of a tool group do.
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

/** When a repeating timer of the question comes: the words of its card, or else its next time. */
const { whenOf } = useCardTimerLabels()
function timerWords(timer: CardHeldUse['timer']) {
  return timer ? timer.every ?? whenOf(timer.at) : ''
}

/**
 * Whether the part takes no events. In the chat, a part takes events until its card ends it, or a newer part of its
 * kind comes, so the owner can play on while the chat goes on. An archived chat takes none.
 */
const locked = computed(() => {
  if (context.preview)
    return false
  const current = place.value
  if (!current || sessions.sessionMetas[current.sessionId]?.archivedAt !== undefined)
    return true
  return !livePartOf(sessions.getSessionMessagesIfLoaded(current.sessionId) ?? [], current.messageId, current.partId)
})

/**
 * The state of a drag or a pinch that is still under the hand. The card draws from it, and the part stores only the
 * last one when the hand lets go, so a drag does not write the chat on every frame.
 */
const moving = shallowRef<{ state: unknown, text: string }>()
const state = computed(() => moving.value ? moving.value.state : props.part.state)

// Gradients and clip paths name each other by id, so every card names its own ids apart from the other cards.
const idPrefix = `card-${useId()}`
/** The storage of the recipe, as the script reads it. */
const sharedStored = computed(() => props.owner ? storedOfCard(props.script, props.owner) : null)
/** What a preview stored, which stays in the view. Until the preview stores, it reads the storage of the recipe. */
const previewStored = shallowRef<{ value: unknown }>()
/** Set once the owner acts on a preview, which then says that nothing it does is saved. */
const previewTouched = shallowRef(false)
/**
 * The note shows only on a card whose recipe keeps a storage. Its preview starts from data that the owner stored, so a
 * count that goes back after the preview reads as a fault. A card without a storage starts empty every time.
 */
const declaresStorage = computed(() => Boolean(props.script.storage()))
const stored = computed(() => previewStored.value ? previewStored.value.value : sharedStored.value)

/** Ticks while a card that counts time from `Date` shows, so it draws again. Nothing stores the ticks. */
const clock = shallowRef(0)
const node = computed(() => {
  void clock.value
  const read = readCardNode(props.script.view(props.part.data, state.value, props.card, stored.value), idPrefix).node
  // A script can fail on a state that the card table did not see when it chose this card, for example under a drag or on
  // a tick of the clock. The error reaches the bubble, which draws the part with the card under this one, or its text.
  if (!read)
    throw new Error(`The script of "${props.part.kind}" draws nothing for the state of the part.`)
  return read
})
const REDRAW_MS: Record<string, number> = { second: millisecondsInSecond, minute: millisecondsInMinute }
watch(() => node.value.tag === 'card' ? REDRAW_MS[node.value.attrs.redraw ?? ''] : undefined, (interval, _old, onCleanup) => {
  if (!interval)
    return
  const timer = setInterval(() => clock.value++, interval)
  onCleanup(() => clearInterval(timer))
}, { immediate: true })

/**
 * The runtime of a preview and its ledger, which the view keeps. The view changes its ledger with the functions of the
 * ledger of the chat (see `card-ledger.ts`), so its timers, its questions, and its stops follow the rules of the chat.
 */
const PREVIEW_ID = 'preview'
const previewPlace = computed<CardPlace>(() => ({ sessionId: PREVIEW_ID, messageId: PREVIEW_ID, partId: PREVIEW_ID, kind: props.part.kind }))
const previewTimers = new CardTimerClock()
/** The time that the clock of the view waits for, by the name of each timer. */
const previewArmed = new Map<string, number>()
const previewLedger = shallowRef<CardLedger>({ entries: [] })
const previewEnded = shallowRef(false)
/** The fires of the timers of the view run one at a time, after the change of the ledger that armed them. */
let previewFires: Promise<void> = Promise.resolve()
const preview = context.preview ? createPreviewRuntime() : undefined

function stopPreview() {
  preview?.dispose()
  previewTimers.dispose()
  previewArmed.clear()
  previewLedger.value = { entries: [] }
}
onBeforeUnmount(stopPreview)
// A preview that turns off, for example on an approval card that the owner decided, stops its timers and its questions.
watch(() => context.preview, (on) => {
  if (!on)
    stopPreview()
})

/** Changes the ledger of the view, and arms its clock as the ledger is now. A timer whose fire runs waits for its end. */
function inPreviewLedger<T>(run: (ledger: CardLedger) => T): T {
  const ledger = structuredClone(toRaw(previewLedger.value))
  const result = run(ledger)
  previewLedger.value = ledger
  const firing = new Set((ledger.work ?? []).flatMap(work => work.kind === 'fire' && work.from ? [work.from.name] : []))
  const due = new Map(ledger.entries.flatMap(entry => entry.name !== undefined && !firing.has(entry.name) ? [[entry.name, entry.at] as const] : []))
  for (const [name, at] of due) {
    if (previewArmed.get(name) === at)
      continue
    previewArmed.set(name, at)
    previewTimers.arm(name, at, (missed) => {
      previewArmed.delete(name)
      previewFires = previewFires.then(() => firePreviewTimer(name, at, missed)).catch(error => console.warn('[cards] A timer of a preview did not fire:', error))
    })
  }
  for (const name of previewArmed.keys()) {
    if (!due.has(name)) {
      previewTimers.disarm(name)
      previewArmed.delete(name)
    }
  }
  return result
}

/** Fires a timer of the view as a timer in the chat fires, also for a missed time. A fired timer leaves the ledger. */
async function firePreviewTimer(name: string, at: number, missed: boolean) {
  const fire = nanoid()
  const timer = inPreviewLedger((ledger) => {
    const current = ledger.entries.find(entry => entry.name === name && entry.at === at)
    if (current)
      ledger.work = [...(ledger.work ?? []), { id: fire, ...previewPlace.value, kind: 'fire', from: sourceOf(name, current), at, context: PREVIEW_ID }]
    return current
  })
  if (!timer || !preview)
    return
  try {
    const { event, options } = timerEvent(name, timer, missed, fire)
    await preview.dispatch(event, 'wake', options)
  }
  finally {
    // The card set the timer again when it has another time now. A stop of its chain removed it already.
    inPreviewLedger((ledger) => {
      if (!workAlive(ledger, fire))
        return
      ledger.work = (ledger.work ?? []).filter(work => work.id !== fire)
      ledger.entries = ledger.entries.filter(entry => entry.name !== name || entry.at !== at)
    })
  }
}

/** The purpose that the recipe of the card gives a capability now, or undefined when the recipe does not declare it. */
function purposeOf(kind: string) {
  return recipe.value?.permissions?.find(entry => entry.kind === kind)?.purpose
}

function createPreviewRuntime() {
  const { ask } = useCardAsk()
  const host: CardPartHost = {
    script: async () => ({ script: props.script, card: props.card }),
    read: () => previewEnded.value ? undefined : { data: props.part.data, state: state.value, text: props.part.text },
    apply: async (change, work) => {
      if (change.ended)
        previewEnded.value = true
      const stopped = inPreviewLedger(ledger => applyTimers(ledger, previewPlace.value, change, {}, work === undefined || workAlive(ledger, work)))
      if ('state' in change || change.text !== undefined)
        await context.update('state' in change ? change.state : props.part.state, change.text ?? props.part.text)
      return stopped
    },
    capability: (kind) => {
      const permission = recipe.value?.permissions?.find(entry => entry.kind === kind)
      if (!permission)
        return 'missing'
      return permission.allowed ? 'allowed' : 'ask'
    },
    purpose: kind => purposeOf(kind) ?? '',
    stored: async () => stored.value,
    // A preview stores nothing: what its card keeps stays in this view.
    store: async (_script, value) => {
      previewStored.value = { value }
    },
    hold: async (held, work) => {
      const purpose = purposeOf(held.use.kind)
      if (purpose === undefined)
        return
      inPreviewLedger((ledger) => {
        if (work === undefined || workAlive(ledger, work))
          addQuestion(ledger, { id: nanoid(), ...previewPlace.value, event: held.event, purpose, module: '', ...(held.from ? { from: held.from } : {}), use: held.use, askedAt: Date.now() })
      })
    },
    begin: async (kind, event, from, parent) => inPreviewLedger((ledger) => {
      if (parent !== undefined && !workAlive(ledger, parent))
        return undefined
      const id = nanoid()
      ledger.work = [...(ledger.work ?? []), { id, ...previewPlace.value, kind, event, ...(from ? { from } : {}), context: PREVIEW_ID }]
      return id
    }),
    end: async (work) => {
      inPreviewLedger((ledger) => {
        ledger.work = (ledger.work ?? []).filter(record => record.id !== work)
      })
    },
    allowAlways: async (kind) => {
      if (recipe.value)
        await recipes.setPermissionAllowed(recipe.value.id, kind, true)
    },
    ask: async (prompt, text, signal) => {
      if (!recipe.value)
        return { error: 'The card has no recipe.' }
      return ask({ recipe: recipe.value, card: props.card ?? recipe.value.name, text, prompt }, signal)
    },
    fetch: fetchForCard,
    // A preview sends nothing to the chat.
    report: () => {},
    // A preview has no stage of a character.
    act: () => {},
  }
  return new CardPartRuntime(host)
}

/** The use that waits for the owner, with the purpose that the recipe gave when the card asked. */
const held = computed<CardHeldUse | undefined>(() => {
  if (preview) {
    const question = shownQuestions(previewLedger.value).get(cardPlaceKey(previewPlace.value))
    return question && heldUseOf(question)
  }
  return place.value ? runtimeStore.held[cardPlaceKey(place.value)] : undefined
})

/**
 * Answers the question of a preview. The code of a preview is the code that the view shows, so the answer checks the
 * purpose only.
 */
async function decidePreview(runtime: CardPartRuntime, choice: 'once' | 'always' | 'deny', id: string) {
  const answer = nanoid()
  const allows = choice !== 'deny'
  const question = inPreviewLedger(ledger => answerQuestion(ledger, id, allows, answer, PREVIEW_ID))
  if (!question)
    return
  try {
    await runtime.decide(question, choice, purposeOf(question.use.kind) === question.purpose, answer)
  }
  finally {
    if (allows) {
      inPreviewLedger((ledger) => {
        ledger.work = (ledger.work ?? []).filter(record => record.id !== answer)
      })
    }
  }
}

/** Answers the question that this view shows, by its id, so a second answer to it decides nothing. */
async function decide(choice: 'once' | 'always' | 'deny') {
  const id = held.value?.id
  if (id === undefined)
    return
  if (preview)
    await decidePreview(preview, choice, id)
  else if (place.value)
    await runtimeStore.decide(choice, id)
}

/** Runs one event of the hand in the runtime of the part. */
function dispatch(event: CardEvent, base?: { state: unknown, text: string }): Promise<CardDispatchResult> {
  if (preview)
    return preview.dispatch(event, 'hand', { base })
  return runtimeStore.dispatch(place.value!, event, 'hand', { base })
}

/** Runs the effects that need the hand of the owner in this view. */
async function runHandEffects(hand: CardHandEffects | undefined) {
  if (!hand)
    return
  // The owner pressed, and the card wrote the text, so the message keeps its card. The Host then asks for each action.
  if (hand.send && place.value && ownerSend)
    await ownerSend({ sessionId: place.value.sessionId, text: hand.send, messageId: nanoid(), sentByCard: { source: cardNoticeSource(recipe.value?.name ?? props.part.kind), recipeId: recipe.value?.id ?? props.part.kind } })
  if (hand.save)
    await saveFile(hand.save)
  if (hand.open)
    openFile(hand.open)
}

/** The file extension of a content type, for the name of a saved file that the card did not name. */
const EXTENSIONS: Record<string, string> = { 'text/markdown': 'md', 'application/json': 'json', 'text/csv': 'csv', 'text/html': 'html' }

/** Gives the owner the file to save. With a `name`, the card gets the event once the file is given. */
async function saveFile(file: NonNullable<CardHandEffects['save']>) {
  const type = file.type ?? 'text/plain'
  const fileName = file.fileName ?? `${recipe.value?.name ?? props.card ?? 'card'}.${EXTENSIONS[type] ?? 'txt'}`
  useDownload(new Blob([file.text], { type }), fileName).download()
  // A press that ended the card gives its file last, and an ended card takes no event.
  if (!file.name || locked.value || previewEnded.value)
    return
  const result = await dispatch({ name: file.name, value: { fileName } })
  if (result.status === 'done')
    await runHandEffects({ send: result.hand?.send })
}

/**
 * The file picker of the card. It opens on a press, and the event that opened it gets the text of the file as an event
 * of the hand. A file over the limit sends an error.
 */
const fileDialog = useFileDialog({ multiple: false, reset: true })
let pickingEvent: string | undefined
fileDialog.onChange(async (files) => {
  const file = files?.[0]
  const name = pickingEvent
  pickingEvent = undefined
  if (!file || !name)
    return
  const value = file.size > CARD_READ_LIMIT_BYTES
    ? { error: 'The file is too large.', name: file.name }
    : { name: file.name, type: file.type, text: await file.text() }
  const result = await dispatch({ name, value })
  if (result.status === 'done')
    await runHandEffects({ send: result.hand?.send, save: result.hand?.save })
})

function openFile(request: { name: string, accept?: string }) {
  pickingEvent = request.name
  fileDialog.open({ accept: request.accept ?? '*' })
}

/** Shows the state under the hand until the part stores the state of the end. */
function releaseMoving(before: BubblePart) {
  if (props.part !== before) {
    moving.value = undefined
    return
  }
  const stop = watch(() => props.part, () => {
    moving.value = undefined
    stop()
  })
}

async function onEvent(event: CardEvent, phase: CardEventPhase) {
  if (locked.value)
    return
  if (context.preview)
    previewTouched.value = true
  if (phase === 'move') {
    // A move only draws. Every other effect waits for the end, so a drag never sends on each frame.
    const outcome = props.script.explainOn(event, props.part.data, state.value, props.card, stored.value)
    const update = 'effects' in outcome ? outcome.effects?.update : undefined
    if (update)
      moving.value = { state: update.state, text: update.text ?? props.part.text }
    return
  }
  const before = props.part
  const base = phase === 'end' ? moving.value : undefined
  const result = await dispatch(event, base)
  if (result.status === 'done' && result.changed && base)
    releaseMoving(before)
  else
    moving.value = undefined
  if (result.status === 'done')
    await runHandEffects(result.hand)
}
</script>

<template>
  <!-- The frame keeps every element inside the card: it is the box of fixed elements, it clips, and it isolates layers. -->
  <!-- It is as wide as a card reads well, so a wide chat window does not stretch a drawing across the screen. -->
  <div
    :class="[
      'script-card', 'relative isolate overflow-hidden [contain:layout_paint]', 'max-w-xl', 'rounded-2xl',
      'text-sm', 'text-neutral-800 dark:text-neutral-100',
    ]"
  >
    <CardNodeView :node="node" :disabled="locked" @event="onEvent" />
    <!-- The card asks the owner before it uses a capability, at the moment it needs to, with the purpose of the recipe. -->
    <!-- The question has the surface of a card, so it stands apart on a reply and on a row of Settings. Its text keeps
      the full width, and the answers sit under it, as in the approval card of a reply. -->
    <!-- The wrapper has no padding, so only its height moves and the question stays at its place while it opens. It is a
      flow root, so the margin of the question stays inside it at rest as it does while it moves, and the edge starts
      where it rests. -->
    <TransitionVertical :duration="edgeDuration">
      <div v-if="held && !locked" :class="['flow-root']">
        <div
          :class="[
            'mt-2 flex flex-col gap-2', 'rounded-xl', 'bg-white dark:bg-neutral-900', 'px-3 py-2.5',
            'text-xs', 'text-neutral-700 dark:text-neutral-300',
          ]"
        >
          <div :class="['flex items-start gap-2']">
            <span :class="[HELD_ICONS[held.kind], 'shrink-0 text-base', 'text-neutral-500 dark:text-neutral-400']" aria-hidden="true" />
            <span :class="['min-w-0 flex-1 break-words', 'leading-4']">{{ t(`stage.chat.card-permission.${held.kind}`, { purpose: held.purpose, every: timerWords(held.timer) }) }}</span>
          </div>
          <div :class="['flex flex-wrap items-center gap-2']">
            <Button size="sm" :label="t('stage.chat.card-permission.allow-once')" @click="decide('once')" />
            <Button size="sm" :label="t('stage.chat.card-permission.allow-always')" @click="decide('always')" />
            <Button size="sm" variant="secondary" :label="t('stage.chat.card-permission.deny')" @click="decide('deny')" />
          </div>
        </div>
      </div>
    </TransitionVertical>
    <!-- A preview reads the stored data of its recipe and keeps what it does in this view. Once the owner acts on it,
      it says so, so a count that goes back later does not read as a fault. -->
    <!-- A div, because the card styles reset the margin of each paragraph that a script draws. -->
    <TransitionVertical :duration="edgeDuration">
      <div v-if="context.preview && previewTouched && declaresStorage" :class="['flow-root']">
        <div :class="['mt-3 flex items-center gap-1 px-3', 'text-[11px]', 'text-neutral-500 dark:text-neutral-400']">
          <span :class="['i-mingcute:information-line', 'shrink-0 text-xs']" aria-hidden="true" />
          {{ t('stage.chat.card-preview-note') }}
        </div>
      </div>
    </TransitionVertical>
  </div>
</template>

<style scoped>
/*
 * The colors of the app for card scripts. They follow the theme hue and dark mode. Each element reads them again, so
 * the tone of a card frame, which sets the hue inside it, colors them too.
 */
.script-card,
.script-card :deep(*) {
  --text: theme('colors.neutral.800', #262626);
  --muted: theme('colors.neutral.500', #737373);
  --line: theme('colors.neutral.200', #e5e5e5);
  --surface: theme('colors.neutral.100', #f5f5f5);
  --accent: theme('colors.primary.500', oklch(62% 0.15 var(--chromatic-hue)));
  --accent-soft: theme('colors.primary.100', oklch(95% 0.03 var(--chromatic-hue)));
  --on-accent: #fff;
}

.dark .script-card,
.dark .script-card :deep(*) {
  --text: theme('colors.neutral.100', #f5f5f5);
  --muted: theme('colors.neutral.400', #a3a3a3);
  --line: theme('colors.neutral.700', #404040);
  --surface: theme('colors.neutral.800', #262626);
  --accent: theme('colors.primary.400', oklch(72% 0.15 var(--chromatic-hue)));
  --accent-soft: theme('colors.primary.900', oklch(30% 0.06 var(--chromatic-hue)));
  --on-accent: theme('colors.neutral.950', #0a0a0a);
}

/* The elements that a script leaves without a style get the look of the app. A style of the script wins. */
.script-card :deep(button) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  border: 0;
  border-radius: 0.625rem;
  padding: 0.3125rem 0.75rem;
  /* The fill mixes the text color into what lies below, so a button shows on the card and on a surface of the card. */
  background: color-mix(in oklab, var(--text) 7%, transparent);
  color: var(--text);
  font: inherit;
  cursor: pointer;
  transition: background-color 150ms ease-out;
}

.script-card :deep(button:hover) {
  background: color-mix(in oklab, var(--text) 12%, transparent);
}

.script-card :deep(:is(input, textarea)) {
  min-width: 0;
  border: 0;
  border-radius: 0.625rem;
  padding: 0.375rem 0.625rem;
  background: color-mix(in oklab, var(--text) 7%, transparent);
  color: var(--text);
  font: inherit;
  outline: none;
  transition: box-shadow 150ms ease-out;
}

.script-card :deep(:is(input, textarea):focus) {
  box-shadow: 0 0 0 2px var(--accent);
}

.script-card :deep(:is(progress, meter)) {
  appearance: none;
  width: 100%;
  height: 0.5rem;
  border: 0;
  border-radius: 9999px;
  overflow: hidden;
  background: color-mix(in oklab, var(--text) 8%, transparent);
}

.script-card :deep(progress::-webkit-progress-bar),
.script-card :deep(meter::-webkit-meter-bar) {
  border: 0;
  background: transparent;
}

.script-card :deep(progress::-webkit-progress-value),
.script-card :deep(meter::-webkit-meter-optimum-value) {
  border-radius: 9999px;
  background: var(--accent);
}

.script-card :deep(:is(h1, h2, h3, h4, p)) {
  margin: 0;
}

.script-card :deep(h1) {
  font-size: 1.375rem;
  font-weight: 700;
}

.script-card :deep(h2) {
  font-size: 1.0625rem;
  font-weight: 600;
}

.script-card :deep(:is(h3, h4)) {
  font-size: 0.875rem;
  font-weight: 600;
}

.script-card :deep(small) {
  color: var(--muted);
  font-size: 0.75rem;
}

.script-card :deep(table) {
  width: 100%;
  border-collapse: collapse;
}

.script-card :deep(:is(th, td)) {
  padding: 0.25rem 0.5rem;
  text-align: left;
}

.script-card :deep(th) {
  color: var(--muted);
  font-weight: 500;
}

/*
 * A drawing with only a viewBox takes the width of the card and grows its height by the ratio. It stays inside a
 * height that fits the chat, and the viewBox keeps its ratio inside the box.
 */
.script-card :deep(svg) {
  max-width: 100%;
  max-height: 22rem;
}
</style>
