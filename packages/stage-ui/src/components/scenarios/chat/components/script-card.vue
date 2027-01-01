<script setup lang="ts">
import type { BubbleCardOwner, BubblePart } from '../../../../libs/bubble-cards'
import type { CardLedger, CardPlace } from '../../../../libs/bubble-cards/card-ledger'
import type { CardLedgerStore } from '../../../../libs/bubble-cards/card-timer-scheduler'
import type { CardDispatchResult, CardHandEffects, CardHeldUse, CardPartHost } from '../../../../libs/bubble-cards/part-runtime'
import type { CardEvent, CardRunning, CardScript } from '../../../../libs/bubble-cards/script'
import type { CardEventPhase } from './card-node-view'

import { Button, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { useFileDialog, usePreferredReducedMotion } from '@vueuse/core'
import { millisecondsInMinute, millisecondsInSecond } from 'date-fns/constants'
import { nanoid } from 'nanoid'
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, toRaw, useId, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import CardNodeView from './card-node-view'

import { useDownload } from '../../../../composables/download'
import { useCardTimerLabels } from '../../../../composables/use-card-timer-labels'
import { useBubbleCardContext } from '../../../../libs/bubble-cards'
import { CARD_READ_LIMIT_BYTES, fetchForCard } from '../../../../libs/bubble-cards/card-fetch'
import { CARD_HELD_KINDS, placeOf, shownQuestions } from '../../../../libs/bubble-cards/card-ledger'
import { readCardNode } from '../../../../libs/bubble-cards/card-node'
import { CardTimerScheduler } from '../../../../libs/bubble-cards/card-timer-scheduler'
import { CardPartRuntime, heldUseOf, livePartOf } from '../../../../libs/bubble-cards/part-runtime'
import { NO_RUNNING } from '../../../../libs/bubble-cards/script'
import { capabilityOf } from '../../../../libs/recipe-content'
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

const permissionLabels = {
  model: (params: { purpose: string, every: string }) => t('stage.chat.card-permission.model', params),
  network: (params: { purpose: string, every: string }) => t('stage.chat.card-permission.network', params),
  timers: (params: { purpose: string, every: string }) => t('stage.chat.card-permission.timers', params),
}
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
const HELD_ICONS: Record<CardHeldUse['kind'], string> = { model: 'i-tabler:sparkles', network: 'i-tabler:world', timers: 'i-tabler:alarm', check: 'i-tabler:clipboard-check' }

// The question and the note below a card open and close on their bottom edge, as the rows of a tool group do.
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

/** When a repeating timer of the question comes: the words of its card, or else its next time. */
const { whenOf } = useCardTimerLabels()
function timerWords(timer: CardHeldUse['timer']) {
  return timer ? timer.every ?? whenOf(timer.at) : ''
}

/**
 * Whether the part takes no events. In the chat, a part takes events until its card ends it, also when a newer part of
 * its kind comes, so the owner can play on while the chat goes on. An archived chat takes none, and neither does a part
 * that sync brought from another device.
 */
const locked = computed(() => {
  if (context.preview)
    return false
  const current = place.value
  if (!current || sessions.sessionMetas[current.sessionId]?.archivedAt !== undefined)
    return true
  return !livePartOf(sessions.getSessionMessagesIfLoaded(current.sessionId) ?? [], current.messageId, current.partId, runtimeStore.partRunner())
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

/** The scripts that the part runs now. A preview runs none. */
const running = computed<CardRunning>(() => (place.value && runtimeStore.running[cardPlaceKey(place.value)]) ?? NO_RUNNING)

/** Ticks while a card that counts time from `Date` shows, so it draws again. Nothing stores the ticks. */
const clock = shallowRef(0)
const node = computed(() => {
  void clock.value
  const read = readCardNode(props.script.view(props.part.data, state.value, props.card, stored.value, running.value), idPrefix).node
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
 * The runtime of a preview, and its ledger, which the view keeps in memory. A `CardTimerScheduler` runs that ledger, as
 * one runs the ledger of the chat, so the timers, the questions, and the stops of a preview follow the rules of the
 * chat: a fire that fails or misses stalls, and a next time waits for the owner.
 */
const PREVIEW_ID = 'preview'
const previewPlace = computed<CardPlace>(() => ({ sessionId: PREVIEW_ID, messageId: PREVIEW_ID, partId: PREVIEW_ID, kind: props.part.kind }))
const previewLedger = shallowRef<CardLedger>({ entries: [] })
const previewEnded = shallowRef(false)
const preview = context.preview ? createPreview() : undefined

function stopPreview() {
  preview?.runtime.dispose()
  preview?.scheduler.stop()
  previewLedger.value = { entries: [] }
}
onBeforeUnmount(stopPreview)
// A preview that turns off, for example on an approval card that the owner decided, stops its timers and its questions.
watch(() => context.preview, (on) => {
  if (!on)
    stopPreview()
})
if (preview)
  void preview.scheduler.start()

/** The purpose that the recipe of the card gives a capability now, or undefined when the recipe does not declare it. */
function purposeOf(kind: string) {
  return recipe.value?.permissions?.find(entry => entry.kind === kind)?.purpose
}

function createPreview() {
  const { ask } = useCardAsk()
  const ledger: CardLedgerStore = {
    read: async () => structuredClone(toRaw(previewLedger.value)),
    // The change runs at once and alone, as one transaction does.
    transact: async (run) => {
      const next = structuredClone(toRaw(previewLedger.value))
      const result = run(next)
      previewLedger.value = next
      return { result, ledger: structuredClone(next) }
    },
  }
  /** What a change of the ledger gave, or undefined after the preview stopped. */
  function unless<T>(result: T | 'stale') {
    return result === 'stale' ? undefined : result
  }
  const host: CardPartHost = {
    script: async () => ({ script: props.script, card: props.card }),
    read: () => previewEnded.value ? undefined : { data: props.part.data, state: state.value, text: props.part.text },
    // A question of the preview shows the purpose that the recipe gives now. The preview has no stored code to hash.
    apply: async (change, work) => {
      const shows = Object.fromEntries(CARD_HELD_KINDS.flatMap((kind) => {
        const purpose = purposeOf(kind)
        return purpose === undefined ? [] : [[kind, { purpose, module: '' }]]
      }))
      const applied = unless(await schedulerOf().apply(previewPlace.value, change, {}, work, { context: PREVIEW_ID, shows }))
      if (!applied)
        return undefined
      if (change.ended)
        previewEnded.value = true
      if ('state' in change || change.text !== undefined)
        await context.update('state' in change ? change.state : props.part.state, change.text ?? props.part.text)
      return applied
    },
    // A new version that waits takes the grants of its recipe as they are now, so a grant taken back there holds here.
    capability: kind => recipe.value ? capabilityOf(recipe.value, kind, recipes.recipes) : 'missing',
    purpose: kind => purposeOf(kind) ?? '',
    // A preview stores nothing: what its card keeps stays in this view.
    withStored: async (_script, use) => {
      const step = await use(stored.value)
      if (step.store)
        previewStored.value = { value: step.store.value }
      return step.result
    },
    end: async (work) => {
      await schedulerOf().end(work)
    },
    take: async (budget, call) => unless(await schedulerOf().take(budget, call)) ?? false,
    allowAlways: async (kind, purpose) => {
      return recipe.value !== undefined && await recipes.setPermissionAllowed(recipe.value.id, kind, purpose, true) === 'granted'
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
  const runtime = new CardPartRuntime(host)
  const scheduler = new CardTimerScheduler(ledger, {
    context: PREVIEW_ID,
    runtime: () => runtime,
    firable: () => 'fire',
    placeOf: async record => placeOf(record),
    endFire: async (fire, outcome) => {
      await scheduler.endFire(fire, outcome)
    },
    // The view reads the questions from `previewLedger`, which the change wrote already.
    publish: () => {},
  })
  // The host reaches the scheduler through this function, because the scheduler needs the runtime of the host.
  function schedulerOf() {
    return scheduler
  }
  return { runtime, scheduler }
}

/** The use that waits for the owner, with the purpose that the recipe gave when the card asked. */
const held = computed<CardHeldUse | undefined>(() => {
  if (preview) {
    const question = shownQuestions(previewLedger.value).get(cardPlaceKey(previewPlace.value))
    return question && heldUseOf(question)
  }
  return place.value ? runtimeStore.held[cardPlaceKey(place.value)] : undefined
})

/** Answers the question that this view shows, by its id, so a second answer to it decides nothing. */
async function decide(choice: 'once' | 'always' | 'deny', words?: string) {
  const id = held.value?.id
  if (id === undefined)
    return
  // The code of a preview is the code that the view shows, so its answer checks the purpose only.
  if (preview)
    await preview.scheduler.decide(choice, id, async question => purposeOf(question.use.kind) === question.purpose)
  else if (place.value)
    await runtimeStore.decide(choice, id, words)
}

/** What the owner writes about a run that did not work. Undefined until the owner says so. */
const complaint = ref<string>()
const complaintInput = useTemplateRef<HTMLTextAreaElement>('complaintInput')
watch(() => held.value?.id, () => complaint.value = undefined)

function complain() {
  complaint.value = ''
  void nextTick(() => complaintInput.value?.focus())
}

/** Enter sends the words, and Escape goes back. An input method takes both keys while it composes. */
function onComplaintKey(event: KeyboardEvent) {
  if (event.isComposing)
    return
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void decide('deny', complaint.value?.trim())
  }
  else if (event.key === 'Escape') {
    event.preventDefault()
    complaint.value = undefined
  }
}

/**
 * Runs one event of the hand in the runtime of the part. An event that follows a press, for example the event of a saved
 * file, spends what the press left in `spend`.
 */
function dispatch(event: CardEvent, base?: { state: unknown, text: string }, spend?: CardHandEffects['receipt']): Promise<CardDispatchResult> {
  if (preview)
    return preview.runtime.dispatch(event, 'hand', { base, ...spend })
  return runtimeStore.dispatch(place.value!, event, 'hand', { base, ...spend })
}

/** Runs the effects that need the hand of the owner in this view. */
async function runHandEffects(hand: CardHandEffects | undefined) {
  if (!hand)
    return
  // The owner pressed, and the card wrote the text, so the message keeps its card. The Host then asks for each action.
  if (hand.send && place.value && ownerSend)
    await ownerSend({ sessionId: place.value.sessionId, text: hand.send, messageId: nanoid(), sentByCard: { source: cardNoticeSource(recipe.value?.name ?? props.part.kind), recipeId: recipe.value?.id ?? props.part.kind } })
  if (hand.save)
    await saveFile(hand.save, hand.receipt)
  if (hand.open)
    openFile(hand.open)
}

/** The file extension of a content type, for the name of a saved file that the card did not name. */
const EXTENSIONS: Record<string, string> = { 'text/markdown': 'md', 'application/json': 'json', 'text/csv': 'csv', 'text/html': 'html' }

/** Gives the owner the file to save. With a `name`, the card gets the event once the file is given. */
async function saveFile(file: NonNullable<CardHandEffects['save']>, receipt: CardHandEffects['receipt']) {
  const type = file.type ?? 'text/plain'
  const fileName = file.fileName ?? `${recipe.value?.name ?? props.card ?? 'card'}.${EXTENSIONS[type] ?? 'txt'}`
  useDownload(new Blob([file.text], { type }), fileName).download()
  // A press that ended the card gives its file last, and an ended card takes no event.
  if (!file.name || locked.value || previewEnded.value)
    return
  const result = await dispatch({ name: file.name, value: { fileName } }, undefined, receipt)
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
    const outcome = props.script.explainOn(event, props.part.data, state.value, props.card, stored.value, running.value)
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
      <div v-if="held && (!locked || held.kind === 'check')" :class="['flow-root']">
        <div
          :class="[
            'mt-2 flex flex-col gap-2', 'rounded-xl', 'bg-white dark:bg-neutral-900', 'px-3 py-2.5',
            'text-xs', 'text-neutral-700 dark:text-neutral-300',
          ]"
        >
          <div :class="['flex items-start gap-2']">
            <span :class="[HELD_ICONS[held.kind], 'shrink-0 text-base', 'text-neutral-500 dark:text-neutral-400']" aria-hidden="true" />
            <span v-if="held.kind === 'check'" :class="['min-w-0 flex-1 flex flex-col gap-0.5 break-words', 'leading-4']">
              <span>{{ t('stage.chat.card-check.title') }}</span>
              <span v-for="step in held.steps" :key="step" :class="['line-clamp-2', 'text-neutral-500 dark:text-neutral-400']">{{ step }}</span>
            </span>
            <span v-else :class="['min-w-0 flex-1 break-words', 'leading-4']">{{ permissionLabels[held.kind]({ purpose: held.purpose, every: timerWords(held.timer) }) }}</span>
          </div>
          <form v-if="held.kind === 'check' && complaint !== undefined" :class="['flex flex-col gap-2']" @submit.prevent="decide('deny', complaint.trim())">
            <textarea
              ref="complaintInput"
              v-model="complaint"
              rows="2"
              :placeholder="t('stage.chat.card-check.placeholder')"
              :aria-label="t('stage.chat.card-check.placeholder')"
              :class="[
                'w-full resize-none rounded-md px-2 py-1.5 text-xs outline-none',
                'bg-neutral-100 text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100',
                'focus-visible:ring-2 focus-visible:ring-primary-400/60',
              ]"
              @keydown="onComplaintKey"
            />
            <div :class="['flex items-center gap-2']">
              <Button size="sm" type="submit" :label="t('stage.chat.card-check.send')" />
              <Button size="sm" variant="secondary" :label="t('stage.chat.card-check.back')" @click="complaint = undefined" />
            </div>
          </form>
          <div v-else-if="held.kind === 'check'" :class="['flex flex-wrap items-center gap-2']">
            <Button size="sm" :label="t('stage.chat.card-check.works')" @click="decide('once')" />
            <Button size="sm" variant="secondary" :label="t('stage.chat.card-check.broken')" @click="complain" />
          </div>
          <div v-else :class="['flex flex-wrap items-center gap-2']">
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

/*
 * A slider has the track of a progress bar. The shadow of its thumb fills the track up to the value, and the track clips
 * it. With `accent-color`, Chromium turns the rest of the track dark when the accent is light.
 */
.script-card :deep(input[type='range']) {
  appearance: none;
  width: 100%;
  height: 1rem;
  border-radius: 9999px;
  padding: 0;
  overflow: hidden;
  background: color-mix(in oklab, var(--text) 8%, transparent);
  cursor: pointer;
}

.script-card :deep(input[type='range']::-webkit-slider-thumb) {
  appearance: none;
  box-sizing: border-box;
  width: 1rem;
  height: 1rem;
  border: 0.1875rem solid var(--accent);
  border-radius: 9999px;
  background: var(--on-accent);
  box-shadow: -100vmax 0 0 calc(100vmax - 0.5rem) var(--accent);
}

.script-card :deep(input[type='range']::-moz-range-thumb) {
  box-sizing: border-box;
  width: 1rem;
  height: 1rem;
  border: 0.1875rem solid var(--accent);
  border-radius: 9999px;
  background: var(--on-accent);
  box-shadow: -100vmax 0 0 calc(100vmax - 0.5rem) var(--accent);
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
