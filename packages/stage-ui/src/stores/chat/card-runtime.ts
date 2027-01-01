import type { Emotion } from '../../constants/emotions'
import type { CardCall, CardFreshStep, CardLedger, CardPartSnapshot, CardPartWrite, CardPlace, CardQuestion, CardQuestionShows, CardStoreWrite, CardTimerEntry, CardTimerStall } from '../../libs/bubble-cards/card-ledger'
import type { CardFireOutcome, CardLedgerStore, CardSchedulerHost } from '../../libs/bubble-cards/card-timer-scheduler'
import type { CardApplied, CardDispatchOptions, CardDispatchResult, CardEventOrigin, CardHeldUse, CardPartChange, CardPartHost, CardPartView } from '../../libs/bubble-cards/part-runtime'
import type { CardEvent, CardRunning } from '../../libs/bubble-cards/script'
import type { ChatSlicesPart } from '../../types/chat'
import type { Recipe } from '../recipes'
import type { CardDevice, CardStepAnswer } from './card-scripts'

import { errorMessageFrom } from '@moeru/std'
import { PROFILE_CHAT_SCOPE_ID } from '@proj-airi/stage-shared/storage'
import { until } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia } from 'pinia'
import { hasInjectionContext, inject, onScopeDispose, ref, toRaw, watch } from 'vue'

import { CardLedgerRepo } from '../../database/repos/card-ledger.repo'
import { recipeLocalsRepo } from '../../database/repos/recipe-locals.repo'
import { recipeIdOfCardKind } from '../../libs/bubble-cards'
import { fetchForCard } from '../../libs/bubble-cards/card-fetch'
import { CARD_HELD_KINDS, cardPlaceKey, cardTimerKey, chainMembers, donePartWrite, endWork as endWorkOf, movePart, placeOf, questionChain, removeChain, removePart, shownQuestions, takeQuestion, workAlive } from '../../libs/bubble-cards/card-ledger'
import { REDO_CARD_STEP_TOOL_NAME } from '../../libs/bubble-cards/card-step'
import { storedFor } from '../../libs/bubble-cards/card-storage'
import { applyPartChange, CardTimerScheduler } from '../../libs/bubble-cards/card-timer-scheduler'
import { CardPartRuntime, heldUseOf, livePartOf } from '../../libs/bubble-cards/part-runtime'
import { localsOf } from '../../libs/bubble-cards/recipe-card-check'
import { sha256Hex } from '../../libs/file-transfer/transfer'
import { injectKeyPiniaSynced, syncedRoles } from '../../libs/pinia/synced-context'
import { capabilityOf } from '../../libs/recipe-content'
import { useAiriCardStore } from '../modules/airi-card'
import { useRecipeStorageStore } from '../recipe-storage'
import { useRecipesStore } from '../recipes'
import { useCardAsk } from './card-ask'
import { CardScripts } from './card-scripts'
import { CardTimerOwner } from './card-timer-owner'
import { useChatSessionStore } from './session-store'

export type { CardPlace }
export { versionFor, versionsOf } from '../../database/repos/recipe-locals.repo'
export type { RecipeLocal, RecipeLocalVersion } from '../../database/repos/recipe-locals.repo'
export { cardPlaceKey }

/** A line that a card reports to its conversation. The chat delivers it as a notice that the character answers. */
export interface CardReport {
  sessionId: string
  /** The name of the recipe, which the notice shows as its source. */
  recipe: string
  /** The id of the recipe, so the Host reads what the owner allowed for its cards. */
  recipeId: string
  text: string
}

/** A timer of a card, as the lists of timers show it. */
export interface CardTimerView {
  /** The key that `stopTimer` takes. */
  key: string
  recipeId: string
  name: string
  /** When it fires next, in milliseconds since the Unix epoch. A timer that waits after a miss keeps the time it missed. */
  at: number
  /** The words of the card for how the timer comes again. */
  every?: string
  /** The owner allowed the timer to come again. */
  repeats?: true
  /** The last time that it missed, until a time comes on time. */
  missed?: number
  stalled?: CardTimerStall
  /** The text of its card when the timer was set. */
  text?: string
  /** The session of the card that it notifies. */
  sessionId: string
  /**
   * A next time that waits for the owner to allow it on the card. The row is the question, and a stop of it refuses
   * the question.
   */
  asking?: { name: string, at: number, every?: string }
  /** The other members of its chain, which a stop of it stops too: timers, and next times that wait. */
  stopsWith?: string[]
}

/**
 * What a stop of a timer did. `not-running`: no context runs the timers at the moment, for example while another one
 * takes them over. `not-found`: no timer of the recipe has the key. `stopped`: the timer and the other members of its
 * chain, `alsoStopped`, are gone, and `card` says what its card did with the stops: `notified` when a part of the card
 * keeps the result, `gone` when its chat is deleted, and `failed` when its script failed on one of them.
 */
export type CardTimerStop
  = | { status: 'stopped', card: 'notified' | 'gone' | 'failed', alsoStopped: string[] }
    | { status: 'not-found' }
    | { status: 'not-running' }

/**
 * Whether a timer comes again: the owner allowed it to, or its card gave words for when it comes. The lists put such a
 * timer in the group that repeats, the edit page of a recipe lists only these, and the list tool tells the model.
 */
export function timerRepeats(timer: CardTimerView) {
  return Boolean(timer.repeats || timer.every || timer.asking)
}

/** What a card plays on the character of its session: an emotion, and the line of an answer to the card. */
interface CardAct {
  sessionId: string
  emotion?: Emotion
  line?: string
}

const NOTICE_PREFIX = 'card:'

/** The notice source of a report of a card. {@link cardNoticeNameOf} reads the name back. */
export function cardNoticeSource(recipe: string) {
  return `${NOTICE_PREFIX}${recipe}`
}

/** The recipe name in the source of a card report. `undefined` means a notice from another source. */
export function cardNoticeNameOf(source: string) {
  return source.startsWith(NOTICE_PREFIX) ? source.slice(NOTICE_PREFIX.length) : undefined
}

/** The key of the row of a question in the lists of timers. */
const QUESTION_ROW = 'question:'

/** The recipe and the card that a kind names, among the usable recipes. */
function cardOfKind(recipes: readonly Recipe[], kind: string) {
  for (const recipe of recipes) {
    const prefix = `recipe/${recipe.id}/`
    if (!kind.startsWith(prefix) || !recipe.module)
      continue
    const card = kind.slice(prefix.length)
    if (recipe.cards?.some(entry => entry.name === card))
      return { recipe, card }
  }
  return undefined
}

/** The purpose that a recipe gives a capability now, or undefined when the recipe does not declare it. */
function purposeOf(recipe: Recipe, kind: string) {
  return recipe.permissions?.find(entry => entry.kind === kind)?.purpose
}

/** What the character reads when the code of a card fails. */
function failureText(recipe: Recipe, card: string, problem: string, part: ChatSlicesPart | undefined, unknown = false) {
  return [
    `The card "${card}" of the recipe "${recipe.name}" (id ${recipe.id}) failed. ${problem}`,
    ...(part?.text ? [`The card shows: ${part.text}`] : []),
    unknown
      ? 'Nobody knows whether a call of the script did its work, and a second one can do it twice. Check with your tools what it did, and tell the owner in one line. Do not run it again and change no code for it.'
      : 'Tell the owner in one line what stopped. Finish the work with your tools when the owner still needs it. When the code is wrong, repair it with a change of the recipe.',
  ].join('\n')
}

/** What the character reads when the owner says that the run of a script did not work. */
function notWorkingText(recipe: Recipe, script: string, steps: readonly CardFreshStep[], words: string | undefined) {
  return [
    `The owner says that the run of the script "${script}" of the recipe "${recipe.name}" (id ${recipe.id}) did not work${words ? `: ${words}` : ', and did not say why.'}`,
    `These steps ran with code that is new on this computer:\n${steps.map(({ name, does }) => `- "${name}": ${does}`).join('\n')}`,
    `Find out what went wrong. When the code of a step is wrong, take it back with ${REDO_CARD_STEP_TOOL_NAME} and run the script again. When the card or the script is wrong, change the recipe.`,
  ].join('\n')
}

/** The SHA-256 of the module of a recipe, so a question kept across a restart knows the code that asked it. */
function moduleHashOf(recipe: Recipe) {
  return sha256Hex(new Blob([recipe.module ?? '']))
}

/**
 * The routed actions run only in the context that holds `card-timers`, which keeps the ledger and fires its timers.
 * Without a holder they fail, and the runtimes hand on their own writes after a holder comes.
 */
const inTimerOwner = { roles: [syncedRoles.cardTimers], fallback: 'reject' as const }

/** The characters while they do not read, as one value, so a watcher of them sees no new array. */
const NO_CHARACTERS: readonly string[] = Object.freeze([])
/** The steps of a module that declares none. */
const NO_LOCALS: Readonly<Record<string, unknown>> = Object.freeze({})
/** The capabilities of a recipe that declares none, as one value for the watcher of the purposes. */
const NO_PURPOSES: readonly [string, string][] = Object.freeze([])

/**
 * The runtime of the recipe cards in the chat. It owns every part that takes events: it runs their events through the
 * card scripts and runs their asks and fetches, also while no window shows the part. A view only draws a part and
 * sends the events of the hand here.
 *
 * Every timer, question, and piece of work of a card lives in the ledger of the profile (see `card-ledger.ts`). A
 * `CardTimerScheduler` runs it for one turn of the ledger, so a context that gave the cards away changes nothing more.
 * `CardTimerOwner` says which context runs the cards. This store holds the routed actions, the host of the parts in
 * the chat, and the rules of the chat around the ledger: parts that move, recipes that turn off, and writes of parts.
 *
 * The runtimes and the timers live in the one context that holds `card-timers`, so each part runs once and each timer
 * fires once, also when two windows show the part.
 */
export const useCardRuntimeStore = defineStore('chat-card-runtime', () => {
  const sessions = useChatSessionStore()
  const characters = useAiriCardStore()
  const recipes = useRecipesStore()
  const storage = useRecipeStorageStore()
  const { ask } = useCardAsk()
  // The host of a part calls the routed actions of this store, so the changes of the ledger run in the context of the
  // timers.
  const pinia = getActivePinia()
  const store = () => useCardRuntimeStore(pinia)

  /** The question that each part shows, by the key of its place. Only the context of the runtimes writes it. */
  const held = ref<Record<string, CardHeldUse>>({})
  /** The scripts that each part runs now, by the key of its place. Only the context of the runtimes writes it. */
  const running = ref<Record<string, CardRunning>>({})
  /**
   * How often the steps of this device changed since the start, so an open page of a recipe reads them again. Only the
   * context of the runtimes writes it.
   */
  const stepsChanged = ref(0)
  /** The timers of the profile and the next times that wait, for the lists. Only the context of the runtimes writes it. */
  const timers = ref<CardTimerView[]>([])
  /** Whether a context published the timers since the start, so a list tells "no timers" from "not read yet". */
  const timersReady = ref(false)
  /** Why the timers did not start, for example a database that does not save. A retry clears it. */
  const timersProblem = ref<string>()
  /**
   * The id of the ledger of this profile on this device, which the parts that it runs record. Every window reads it,
   * so a part that sync brought from another device takes no events in any window.
   */
  const runnerId = ref<string>()

  /** The runtime of each part, with the kind of its card. */
  const runtimes = new Map<string, { runtime: CardPartRuntime, host: CardPartHost, kind: string }>()
  /** Each listener resolves at the end of the turn that reads the report. See `CardScriptsHost.tell`. */
  const reportListeners = new Set<(report: CardReport) => Promise<string | undefined>>()
  const actListeners = new Set<(act: CardAct) => void>()
  const scripts = new CardScripts({
    tell: async (request, text) => (await Promise.all([...reportListeners].map(listener => listener({ sessionId: request.sessionId, recipe: request.recipe, recipeId: request.recipeId, text })))).find(turnId => turnId !== undefined),
    storeCall: (place, call) => sessions.storePartCalls(place.sessionId, place.messageId, place.partId, [call]).catch(error => console.warn('[cards] The record of a call did not save:', error)),
    codeChanged: (recipeId, name) => stepChanged(recipeId, name),
    stop: (place, work, reason) => runtimes.get(cardPlaceKey(place))?.runtime.stopRun(work, reason),
  })

  const ledgerRepo = new CardLedgerRepo()

  /**
   * The id of the ledger as this context read it. Only the context of the timers writes `runnerId`, which every context
   * reads, so a context whose timers did not start knows its device here. The store does not return it, so the windows
   * do not sync it.
   */
  const readRunner = ref<string>()

  /**
   * The id of the ledger of this device, which a new part records. It does not wait for the timers, so a new part has
   * its device also when the timers did not start. It rejects when the ledger does not read, and the next call tries
   * again.
   */
  async function ensureRunner() {
    const known = partRunner()
    if (known)
      return known
    readRunner.value = await ledgerRepo.transact(ledger => ledger.runner ??= nanoid())
    return readRunner.value
  }
  void ensureRunner().catch(error => console.warn('[cards] The id of the ledger did not read:', error))

  /** The id of the ledger of this device, for a new part and for the test whether a part runs here. */
  function partRunner() {
    return runnerId.value ?? readRunner.value
  }
  /** The scheduler of the turn that this context took, while it runs the timers. */
  let scheduler: CardTimerScheduler | undefined
  /** The start of the timers in this context, while it runs. A change of the ledger waits for it. */
  let starting: Promise<boolean> | undefined
  /** The number of starts so far, so a start that a newer start replaced sets up nothing. */
  let starts = 0
  /** The turn of each scheduler. */
  const turnOf = new WeakMap<CardTimerScheduler, number>()

  const synced = hasInjectionContext() ? inject(injectKeyPiniaSynced, undefined) : undefined
  /** The id of this context in the work of the ledger. */
  const contextId = synced?.participantId ?? nanoid()
  // Each context creates this store at its start, so a context runs the timers as soon as the coordination gives them to
  // it, also a web tab that shows only Settings. A context without synchronization, for example a unit test, runs none.
  const owner = synced
    ? new CardTimerOwner(synced, {
        start: () => void startTimers(),
        stop: () => stopTimers(),
        // A context that left takes the answers of its calls with it. A context that gave the timers back can leave a
        // newer turn in the ledger, and this context takes the next one.
        change: () => void afterCoordination().catch(error => console.warn('[cards] The timers did not follow the windows:', error)),
      })
    : undefined
  // The store of a context that goes away gives up its roles and stops its clock.
  onScopeDispose(() => {
    owner?.dispose()
    scheduler?.stop()
  })

  /**
   * Runs a routed action of this store for a runtime, after a context holds `card-timers`. A holder that leaves before
   * the action reaches it makes the action fail, and the action goes to the next holder.
   */
  async function toCards<T>(call: () => Promise<T>): Promise<T> {
    for (;;) {
      await owner?.whenCardsRun()
      try {
        return await call()
      }
      catch (error) {
        if (owner?.cardsRun)
          throw error
      }
    }
  }

  /** Whether this context can take a new turn: it runs the timers, no start runs, and no other context holds the role. */
  function mayRestart() {
    return Boolean(owner?.owning) && !starting && !owner?.othersRun
  }

  /**
   * Runs `operation` on the scheduler of this context, after the start of the timers. A scheduler whose turn is old
   * gives `stale`. Another context can take a newer turn and give the timers back, for example a window that claimed
   * them for a moment after a sleep. While this context runs the timers and another context holds `card-timers`, the
   * operation waits for the next coordination and runs again, so its write lands in the turn after it. A new turn here
   * then only takes the timers back and forth. While no other context holds the role, this context starts the
   * timers again on the next turn and runs the operation there once. A context that no longer runs the timers gives
   * `undefined`, and the next holder runs the work again.
   */
  async function withScheduler<T>(operation: (current: CardTimerScheduler) => Promise<T | 'stale'>): Promise<T | undefined> {
    for (let restarted = false; ;) {
      if (starting)
        await starting
      const current = scheduler
      if (!current)
        return undefined
      const result = await operation(current)
      if (result !== 'stale')
        return result
      if (!owner?.owning)
        return undefined
      if (owner.othersRun) {
        await owner.nextChange()
        continue
      }
      if (restarted)
        return undefined
      restarted = true
      await (starting ?? startTimers())
    }
  }

  /** Runs `run` on the ledger in one transaction, with the scheduler of this context (see `withScheduler`). */
  async function inLedger<T>(run: (ledger: CardLedger) => T): Promise<{ result: T } | undefined> {
    return withScheduler(current => current.change(run))
  }

  /** The ledger of the turn `turn`, which takes no change once another context took a newer turn. */
  function ledgerOfTurn(turn: number): CardLedgerStore {
    return {
      read: () => ledgerRepo.read(),
      // The storage of an event lands only with a change of this turn, so a context that lost the turn writes nothing.
      transact: (run, store) => ledgerRepo.transact((ledger) => {
        if (ledger.epoch !== turn)
          return 'stale' as const
        return { result: run(ledger), ledger: structuredClone(ledger) }
      }, store && (result => result === 'stale' ? undefined : store)),
    }
  }

  /** The chat around the scheduler: the runtimes of the parts, the moves of parts, and the lists. */
  const schedulerHost: CardSchedulerHost = {
    context: contextId,
    // A question that moved to a chat that the owner sees still belongs to the script that asks.
    runtime: (place, run) => {
      const asking = run === undefined ? undefined : [...runtimes.values()].find(entry => entry.runtime.hasRun(run))
      return (asking ?? runtimeOf(place)).runtime
    },
    firable: (timer) => {
      if (!ofRecipeNow(timer))
        return 'drop'
      // A deleted character has no persona for an ask, and its emotion shows on another character. So its timer
      // stalls and comes back as a missed time with the character. The characters must be read first.
      const characterId = characterOfTimer(timer)
      return characterId && characters.ready && !characters.cards.has(characterId) ? 'character' : 'fire'
    },
    placeOf: record => placeOfRecord(record),
    // The fire ends in the context that runs the timers then, also after a hand-over while its event ran.
    endFire: async (fire, outcome) => {
      await toCards(() => store().endFire(fire, outcome))
    },
    publish: ledger => publish(ledger),
    stale: () => {
      if (mayRestart())
        void startTimers()
    },
    settle: place => settle(place),
  }

  /** Shows the timers, the next times that wait, and the questions of the parts in every window. */
  function publish(ledger: CardLedger) {
    for (const { runtime } of runtimes.values())
      runtime.follow(work => workAlive(ledger, work))
    // The members of each chain of each part, read once for all rows.
    const members = new Map<string, string[]>()
    const membersOf = (record: CardPlace, chain: string | undefined, self: string) => {
      if (!chain)
        return []
      const key = `${cardPlaceKey(record)}\n${chain}`
      let names = members.get(key)
      if (!names) {
        names = chainMembers(ledger, record, chain)
        members.set(key, names)
      }
      return names.filter(name => name !== self)
    }
    const rows: CardTimerView[] = ledger.entries.flatMap((timer) => {
      if (timer.name === undefined)
        return []
      const stopsWith = membersOf(timer, timer.chain, timer.name)
      return [{
        key: cardTimerKey(timer),
        recipeId: recipeIdOfCardKind(timer.kind),
        name: timer.name,
        at: timer.at,
        sessionId: timer.sessionId,
        ...(timer.every ? { every: timer.every } : {}),
        ...(timer.repeats ? { repeats: true as const } : {}),
        ...(timer.stalled ? { stalled: timer.stalled } : {}),
        ...(timer.missed !== undefined ? { missed: timer.missed } : {}),
        ...(timer.text !== undefined ? { text: timer.text } : {}),
        ...(stopsWith.length ? { stopsWith } : {}),
      }]
    })
    for (const question of ledger.questions ?? []) {
      if (question.use.kind !== 'timers')
        continue
      const { name, timer } = question.use.next
      const stopsWith = membersOf(question, questionChain(question), name)
      rows.push({
        key: `${QUESTION_ROW}${question.id}`,
        recipeId: recipeIdOfCardKind(question.kind),
        name,
        at: timer.at,
        sessionId: question.sessionId,
        ...(question.text !== undefined ? { text: question.text } : {}),
        asking: { name, at: timer.at, ...(timer.every ? { every: timer.every } : {}) },
        ...(stopsWith.length ? { stopsWith } : {}),
      })
    }
    // A change of work only leaves the lists as they are, so the views are not written again.
    const shown = Object.fromEntries([...shownQuestions(ledger)].map(([key, question]) => [key, heldUseOf(question)]))
    if (JSON.stringify(rows) !== JSON.stringify(toRaw(timers.value)))
      timers.value = rows
    if (JSON.stringify(shown) !== JSON.stringify(toRaw(held.value)))
      held.value = shown
    timersReady.value = true
  }

  // A recipe that the owner turns off or deletes loses its timers, its questions, and its work.
  // Its parts take no events until it is back. A recipe that turned off and on again, for example on another device,
  // loses them too. The list is empty before the first read, so only a recipe that was in it can leave.
  watch(() => recipes.usable.map(recipe => [recipe.id, recipe.module ?? '', recipe.enabledId ?? ''] as const), (now, before) => {
    const old = new Map((before ?? []).map(([id, module, turn]) => [id, { module, turn }] as const))
    const ended = new Set([...old].filter(([id, { turn }]) => !now.some(([nowId, , nowTurn]) => nowId === id && nowTurn === turn)).map(([id]) => id))
    const changed = new Set(now.filter(([id, module]) => old.has(id) && old.get(id)?.module !== module).map(([id]) => id))
    // The calls of its cards stop too, so an answer on its way cannot set a timer after the recipe turns on again.
    for (const [key, entry] of runtimes) {
      if (!ended.has(recipeIdOfCardKind(entry.kind)))
        continue
      entry.runtime.dispose()
      runtimes.delete(key)
    }
    // Code that the owner replaced makes no more calls, so its scripts stop, and the card hears it with the new code.
    for (const entry of runtimes.values()) {
      if (changed.has(recipeIdOfCardKind(entry.kind)))
        entry.runtime.stopScripts('replaced')
    }
    if (!scheduler)
      return
    if (ended.size) {
      // A timer or a question that the card made in the turn of now stays.
      const gone = (record: CardPlace & CardPartSnapshot) => ended.has(recipeIdOfCardKind(record.kind)) && !ofRecipeNow(record)
      void inLedger((ledger) => {
        ledger.entries = ledger.entries.filter(record => !gone(record))
        ledger.questions = (ledger.questions ?? []).filter(record => !gone(record))
        ledger.work = (ledger.work ?? []).filter(record => !ended.has(recipeIdOfCardKind(record.kind)))
      })
    }
    // A change of the code brings back the timers whose event failed, because the new code can run it.
    if (changed.size)
      void recoverChangedCode(scheduler)
  })

  /**
   * The parts whose question the owner cannot see: in an archived chat, a deleted one, or the hidden session of a
   * background task. There the question comes back on a new part of the card, in the chat of the character.
   */
  function hiddenQuestionKeys() {
    return Object.keys(held.value).filter((key) => {
      const meta = sessions.sessionMetas[key.split('/')[0]]
      return meta ? meta.archivedAt !== undefined || meta.hidden === true : sessions.isReady
    })
  }

  /** Moves each question that the owner cannot see. A question moves once, because its part moves with it. */
  function moveHiddenQuestions(current: CardTimerScheduler) {
    for (const key of hiddenQuestionKeys())
      void moveQuestionsOf(current, key)
  }

  // A question that a chat hides now moves at once. The start of the timers moves the ones that it finds.
  watch(() => hiddenQuestionKeys().join('\n'), () => {
    if (scheduler)
      moveHiddenQuestions(scheduler)
  })

  // A card that left its chat, for example with a deleted message, a retry, or an archive, stops its scripts at once.
  watch(() => Object.keys(running.value).filter(key => runtimes.get(key)?.host.read() === undefined).join('\n'), (keys) => {
    for (const key of keys ? keys.split('\n') : []) {
      runtimes.get(key)?.runtime.dispose()
      runtimes.delete(key)
    }
  })

  // A question shows the purpose and runs the code of its recipe from the moment the card asked. A change of either
  // ends it at once, so the owner never answers a question about a purpose or code that is gone.
  watch(() => recipes.usable.map(recipe => JSON.stringify([recipe.id, recipe.module ?? '', recipe.permissions?.map(permission => [permission.kind, permission.purpose]) ?? NO_PURPOSES])).join('\n'), () => {
    if (scheduler)
      void endStaleQuestions(scheduler).then(runAll).catch(error => console.warn('[cards] A question of an old recipe did not end:', error))
  })

  /** The character of a timer: the one of its chat, or the one that it kept when its chat was gone. */
  function characterOfTimer(timer: CardTimerEntry) {
    return sessions.sessionMetas[timer.sessionId]?.characterId ?? timer.characterId
  }

  // A character that comes back from the bin brings back the timers that stalled because it was deleted.
  watch(() => characters.ready ? [...characters.cards.keys()] : NO_CHARACTERS, (ids) => {
    if (scheduler && ids.length)
      void scheduler.recover(timer => timer.stalled === 'character' && ids.includes(characterOfTimer(timer) ?? ''))
  })

  /** The part that `place` names in the chat, while it takes events. An archived chat takes none. */
  function livePart(place: CardPlace) {
    if (!sessions.index || sessions.sessionMetas[place.sessionId]?.archivedAt !== undefined)
      return undefined
    return livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId, partRunner())
  }

  /**
   * The part that `place` names, while it takes events. The context of the timers loads its session first, because a
   * runtime that went to another context can still write a part that this context did not open.
   */
  async function loadedPart(place: CardPlace) {
    if (sessions.index && !sessions.getSessionMessagesIfLoaded(place.sessionId) && sessions.sessionMetas[place.sessionId])
      await sessions.loadSession(place.sessionId)
    return livePart(place)
  }

  /**
   * Stores a write of a part that the ledger keeps, then drops it from the ledger. The chat takes it only on the version
   * that its event read, so a write that a newer one passed drops without a change. A chat that does not read or does
   * not save keeps the write in the ledger, and the next event of the part or the next start stores it. The writes of
   * parts are no work of the timers, so they go to the stored ledger the same way while the timers run, start, or did not
   * start.
   */
  async function storeWrite(write: CardPartWrite) {
    const stored = await sessions.storePartState(write.sessionId, write.messageId, write.partId, write.state, write.text, write.ended, { rev: write.rev, ...(write.after ? { after: write.after } : {}) }).catch((error: unknown) => {
      console.warn('[cards] The chat did not save a write of a part, so the ledger keeps it:', error)
      return 'unsaved' as const
    })
    // A write that stays in a ledger that does not save stores again later, and the chat then says that it landed.
    if (stored !== 'unloaded' && stored !== 'unsaved')
      await ledgerRepo.transact(ledger => donePartWrite(ledger, write, write.rev)).catch(error => console.warn('[cards] A stored write of a part stays in the ledger:', error))
    return stored
  }

  /**
   * Stores the writes of parts that the ledger keeps, for example after a quit cut them off. An event of a part runs
   * after the writes of its part, so it reads the state that the last event left. `place` limits them to one part. It
   * gives the reason when a write waits, because the ledger does not read, or the chat of a write does not read or save.
   */
  async function completeWrites(place?: CardPlace): Promise<string | undefined> {
    const writes = await ledgerRepo.read().then(ledger => ledger.parts ?? [], (error) => {
      console.warn('[cards] The writes of parts in the ledger did not read:', error)
      return undefined
    })
    if (!writes)
      return 'The saved changes of the card did not read, so the card waits. Try again later.'
    let waits: string | undefined
    for (const write of writes) {
      if (place && cardPlaceKey(write) !== cardPlaceKey(place))
        continue
      if (sessions.sessionMetas[write.sessionId] && !sessions.getSessionMessagesIfLoaded(write.sessionId))
        await sessions.loadSession(write.sessionId)
      const stored = await storeWrite(write)
      if (stored === 'unloaded')
        waits = 'The chat of the card did not read, so the card waits. Try again later.'
      else if (stored === 'unsaved')
        waits = 'The chat of the card did not save, so the card waits. Try again later.'
    }
    return waits
  }

  /** The snapshot of a part for its records in the ledger, after a change. */
  function snapshotOf(place: CardPlace, part: CardPartView, change: CardPartChange): CardPartSnapshot {
    return {
      data: toRaw(part.data),
      state: toRaw('state' in change ? change.state : part.state),
      text: change.text ?? part.text,
      enabledId: cardOfKind(recipes.usable, place.kind)?.recipe.enabledId,
      characterId: sessions.sessionMetas[place.sessionId]?.characterId,
    }
  }

  /**
   * The host of a part in the chat. Before the index of the sessions loads, the part reads as gone, and its runtime
   * stops without a change to its timers. Its changes of the ledger go to the context of the timers.
   */
  function hostOf(place: CardPlace): CardPartHost {
    const key = cardPlaceKey(place)
    // The owner reads the usable recipes at each call, so an edit of the recipe reaches a part that lives on.
    const owner = () => cardOfKind(recipes.usable, place.kind)
    return {
      // A wake can fire in a session that no window opened since the start, so the runtime loads it first.
      load: async () => {
        if (sessions.index && !sessions.getSessionMessagesIfLoaded(place.sessionId) && sessions.sessionMetas[place.sessionId])
          await sessions.loadSession(place.sessionId)
        return completeWrites(place)
      },
      script: async () => {
        const found = owner()
        return found && { script: await recipes.scriptOf(found.recipe), card: found.card }
      },
      read: () => livePart(place),
      // A part that is gone keeps its timers: the next one shows a new part of the card.
      forget: () => {
        runtimes.delete(key)
      },
      forward: (event, origin, options) => toCards(() => store().dispatch(place, event, origin, options)),
      apply: (change, work) => toCards(() => store().applyPart(place, change, work)),
      end: work => toCards(() => store().endWork(work)),
      take: (budget, call) => toCards(() => store().takeCall(budget, call)),
      allowAlways: async (kind, purpose) => {
        const found = owner()
        return found !== undefined && await recipes.setPermissionAllowed(found.recipe.id, kind, purpose, true) === 'granted'
      },
      capability: (kind) => {
        const found = owner()
        return found ? capabilityOf(found.recipe, kind, recipes.recipes) : 'missing'
      },
      purpose: kind => (owner() && purposeOf(owner()!.recipe, kind)) ?? '',
      // The storage belongs to the recipe and the profile, so every part of the recipe in every session reads one value.
      withStored: async (script, use) => {
        const found = owner()
        const declared = script.storage()
        if (!found)
          return (await use(null)).result
        // The value of the event landed with its change (see `applyChange`), so the storage only reads it again.
        return storage.change(found.recipe.id, PROFILE_CHAT_SCOPE_ID, async (record) => {
          const step = await use(storedFor(script, record))
          return { result: step.result, kept: Boolean(step.store && declared) }
        })
      },
      ask: async (prompt, text, signal) => {
        const found = owner()
        if (!found)
          return { error: 'The card has no recipe.' }
        return ask({ recipe: found.recipe, sessionId: place.sessionId, card: found.card, text, prompt }, signal)
      },
      fetch: fetchForCard,
      // The recipe is read at each start, so a change of it holds for the next script.
      runScript: async (run, help, signal) => {
        const found = owner()
        if (!found)
          return { error: 'The card has no recipe.' }
        const script = await recipes.scriptOf(found.recipe)
        const locals = script.read(['locals']) as Record<string, unknown> | undefined
        return scripts.run(place, found.recipe, run, { locals: locals ?? NO_LOCALS, source: script.sourceOf(['runs', run.name]) }, help, signal)
      },
      runsChanged: (now) => {
        const { [key]: _before, ...others } = running.value
        running.value = Object.keys(now).length ? { ...others, [key]: now } : others
      },
      checked: async ({ script, steps }, works, words) => {
        const found = owner()
        if (!found)
          return
        if (works) {
          for (const { name, does, savedAt } of steps)
            await recipeLocalsRepo.mark(found.recipe.id, name, { sentence: does, savedAt }, { unconfirmed: undefined })
          stepsChanged.value++
          return
        }
        reportListeners.forEach(listener => listener({ sessionId: place.sessionId, recipe: found.recipe.name, recipeId: found.recipe.id, text: notWorkingText(found.recipe, script, steps, words) }))
      },
      failed: (problem, unknown) => {
        const found = owner()
        if (found)
          reportListeners.forEach(listener => listener({ sessionId: place.sessionId, recipe: found.recipe.name, recipeId: found.recipe.id, text: failureText(found.recipe, found.card, problem, livePart(place), unknown) }))
      },
      report: (text) => {
        const found = owner()
        if (found)
          reportListeners.forEach(listener => listener({ sessionId: place.sessionId, recipe: found.recipe.name, recipeId: found.recipe.id, text }))
      },
      // The stage holds the voice and the model of the character, so it plays an act as it plays a reply. A background
      // task runs out of sight and never speaks, so its cards do not move the character either.
      act: (act) => {
        if (!sessions.sessionMetas[place.sessionId]?.task)
          actListeners.forEach(listener => listener({ sessionId: place.sessionId, ...act }))
      },
    }
  }

  /** The runtime of a part. A part that takes no more events loses its runtime. */
  function runtimeOf(place: CardPlace) {
    const key = cardPlaceKey(place)
    let entry = runtimes.get(key)
    if (!entry) {
      const host = hostOf(place)
      entry = { runtime: new CardPartRuntime(host), host, kind: place.kind }
      runtimes.set(key, entry)
    }
    return entry
  }

  /** Drops the runtime of a part that takes no more events, after the event that ended it. */
  function settle(place: CardPlace) {
    const key = cardPlaceKey(place)
    const entry = runtimes.get(key)
    if (entry && !entry.host.read()) {
      entry.runtime.dispose()
      runtimes.delete(key)
    }
  }

  /**
   * Runs an event in the runtime of a part. An event of the hand returns the effects that need the hand in the view: a
   * message of the owner, a file to open, and a file to save. A drag passes the state that it draws now as `base`. An
   * event of the model works as a press of the owner, and its result gives the model the ask and the report of the card.
   * An answer comes here from a runtime that went to another context, with the options of its call.
   */
  async function dispatch(place: CardPlace, event: CardEvent, origin: Exclude<CardEventOrigin, 'wake'>, options: CardDispatchOptions = {}): Promise<CardDispatchResult> {
    const result = await runtimeOf(place).runtime.dispatch(event, origin, options)
    settle(place)
    return result
  }

  /**
   * The write of a change to the chat of its part, or undefined for a change of the timers alone. It names the version
   * of the part that the event read, so the chat takes it only on that version.
   */
  function writeOf(place: CardPlace, change: CardPartChange, snapshot: CardPartSnapshot): CardPartWrite | undefined {
    if (!('state' in change) && change.text === undefined && !change.ended)
      return undefined
    return { ...placeOf(place), state: snapshot.state, text: snapshot.text ?? '', ...(change.ended ? { ended: true as const } : {}), rev: nanoid(), ...(change.version ? { after: change.version } : {}) }
  }

  /** The storage of the recipe of a part that a change keeps, or undefined when the change keeps none or the recipe is gone. */
  function storeWriteOf(place: CardPlace, change: CardPartChange): CardStoreWrite | undefined {
    if (!change.store)
      return undefined
    const found = cardOfKind(recipes.usable, place.kind)
    return found && { recipeId: found.recipe.id, userId: PROFILE_CHAT_SCOPE_ID, ...change.store }
  }

  /** What a question of each kind shows for a part: the purpose that its recipe gives now, and the hash of its code. */
  async function questionShows(place: CardPlace): Promise<CardQuestionShows | undefined> {
    const found = cardOfKind(recipes.usable, place.kind)
    if (!found)
      return undefined
    const module = await moduleHashOf(found.recipe)
    return {
      // A yes says that the code of this computer works, whatever the card declares.
      check: { purpose: '', module },
      ...Object.fromEntries(CARD_HELD_KINDS.flatMap((kind) => {
        const purpose = purposeOf(found.recipe, kind)
        return purpose === undefined ? [] : [[kind, { purpose, module }]]
      })),
    }
  }

  /**
   * Applies a change of a part in one transaction of the ledger: its timers, its questions, the work of its calls, and
   * its write, which the ledger keeps until the chat stored it. So a start completes a write that a quit cut off, and an
   * event that cannot keep its timer keeps nothing. The chat stores the write after the transaction.
   */
  async function applyChange(place: CardPlace, change: CardPartChange, work: string | undefined, snapshot: CardPartSnapshot, write: CardPartWrite | undefined): Promise<CardApplied> {
    const shows = change.holds?.length ? await questionShows(place) : undefined
    const store = storeWriteOf(place, change)
    if ((change.holds?.length && !shows) || (change.store && !store))
      return { problem: 'The recipe of the card is not there now.' }
    // A transaction that fails keeps nothing, so the card stays as it was and takes the event again.
    const applied = await withScheduler(current => current.apply(place, change, snapshot, work, { context: contextId, shows }, { part: write, store }))
      .catch((error: unknown) => ({ problem: `The card cannot keep this change now, because the database of the cards does not save: ${errorMessageFrom(error) ?? 'The ledger did not save.'}` }))
    if (applied && 'problem' in applied)
      return applied
    if (applied && write && await storeWrite(write) === 'stale')
      console.warn('[cards] A newer write of the part landed first, so the chat kept it.')
    return applied
  }

  /**
   * Applies a change of a part that its runtime made. The timers that the event sets apply only while its work `work` is
   * in the ledger. After a start that failed in this context, a change of the part alone still goes through the ledger,
   * and a change that the timers keep says why it cannot apply. See `CardApplied` for what it returns.
   */
  async function applyPart(place: CardPlace, change: CardPartChange, work: string | undefined): Promise<CardApplied> {
    if (starting)
      await starting
    const part = await loadedPart(place)
    if (!part)
      return undefined
    const snapshot = snapshotOf(place, part, change)
    const write = writeOf(place, change, snapshot)
    if (!scheduler && timersProblem.value && owner?.owning) {
      if (change.timers || change.stop || change.holds?.length || change.calls?.length)
        return { problem: `The timers of the cards did not start, so the card cannot set a timer, ask, or fetch now: ${timersProblem.value}` }
      // The change goes to the stored ledger by the rule of a turn, so an end drops the timers of the part.
      const store = storeWriteOf(place, change)
      if (change.store && !store)
        return { problem: 'The recipe of the card is not there now.' }
      const unkept = await ledgerRepo.transact(ledger => applyPartChange(ledger, place, change, snapshot, work, { context: contextId }, write), store && (() => store))
        .then(() => undefined, (error: unknown) => errorMessageFrom(error) ?? 'The ledger did not save.')
      // A ledger that does not save, for example a full database, still lets the state change, because the version of the
      // write keeps the order of the writes. An end and a value of the storage wait, because they land only with it.
      if (unkept && (change.ended || store))
        return { problem: `The card cannot keep this change now, because the database of the cards does not save: ${unkept}` }
      if (write)
        await storeWrite(write)
      return { stopped: [], works: [] }
    }
    return applyChange(place, change, work, snapshot, write)
  }

  /** Ends a piece of work: a call after its answer ran, or a use that the owner allowed. */
  async function endWork(work: string) {
    await withScheduler(current => current.end(work))
  }

  /** Takes one call from a budget in the ledger. False when it does not allow it, or when no context runs the timers. */
  async function takeCall(budget: string, call: CardCall) {
    return await withScheduler(current => current.take(budget, call)) ?? false
  }

  /** Ends the fire of a timer. See `CardTimerScheduler.endFire`. */
  async function endFire(fire: string, outcome: CardFireOutcome) {
    await withScheduler(async (current) => {
      const work = outcome === 'failed' ? (await current.read()).work?.find(record => record.id === fire) : undefined
      const found = work && cardOfKind(recipes.usable, work.kind)
      return current.endFire(fire, outcome, found ? await moduleHashOf(found.recipe) : undefined)
    })
  }

  /**
   * Brings back once each timer whose event failed on other code than its recipe has now, as a missed time. A script
   * fails the same way on the same code. The start and each change of the code run it, so a fix that came while no
   * context ran the timers counts too.
   */
  async function recoverChangedCode(current: CardTimerScheduler) {
    const hashes = new Map(await Promise.all(recipes.usable.map(async recipe => [recipe.id, await moduleHashOf(recipe)] as const)))
    await current.recover((timer) => {
      const hash = hashes.get(recipeIdOfCardKind(timer.kind))
      return timer.stalled === 'failed' && hash !== undefined && timer.failedOn !== hash
    })
  }

  /**
   * The answer of the owner to the question `id`. It runs the use only while the recipe still declares the capability
   * with the purpose and the code that the question showed (see `CardTimerScheduler.decide`).
   */
  async function decide(choice: 'once' | 'always' | 'deny', id: string, words?: string) {
    await withScheduler(current => current.decide(choice, id, async (question) => {
      const found = cardOfKind(recipes.usable, question.kind)
      const purpose = found && purposeOf(found.recipe, question.use.kind)
      return found !== undefined && ofRecipeNow(question) && purpose === question.purpose && await moduleHashOf(found.recipe) === question.module
    }, words))
  }

  /** Stops a script that a part runs, for the owner. The card gets the refusal `owner`. */
  async function stopScript(place: Omit<CardPlace, 'kind'>, name: string) {
    runtimes.get(cardPlaceKey(place))?.runtime.stopScript(name, 'owner')
  }

  /** See `CardScripts.waitingSteps`. The turn and the scripts run in this context, so it needs no sync. */
  function waitingSteps(sessionId: string) {
    return scripts.waitingSteps(sessionId)
  }

  /** Answers a step. See `CardScripts.answerStep`. */
  function answerStep(id: string, answer: CardStepAnswer, released: AbortSignal) {
    return scripts.answerStep(id, answer, released)
  }

  function stepsOf(recipeId: string) {
    return recipeLocalsRepo.list(recipeId)
  }

  /** Tells the pages that the code of a step changed. A question about a run of the code of before ends with it. */
  async function stepChanged(recipeId: string, name: string) {
    stepsChanged.value++
    await inLedger((ledger) => {
      ledger.questions = (ledger.questions ?? []).filter(({ kind, use }) => use.kind !== 'check' || recipeIdOfCardKind(kind) !== recipeId || !use.steps.some(step => step.name === name))
    })
  }

  /** Takes the code of a step out of use. The character gets it back at the next run, with `problem`. */
  async function rejectCode(recipeId: string, name: string, problem: string) {
    const recipe = recipes.recipes.find(recipe => recipe.id === recipeId)
    const sentence = (await localsOf(recipe?.module, () => !recipes.blocked.has(recipeId)))[name]
    if (sentence === undefined || !await recipeLocalsRepo.mark(recipeId, name, { sentence }, { problem }))
      return false
    await stepChanged(recipeId, name)
    return true
  }

  /** Keeps code that the owner wrote or brought back for the step that `sentence` describes. */
  async function saveStep(recipeId: string, name: string, code: string, sentence: string) {
    await recipeLocalsRepo.replace(recipeId, name, { code, sentence, savedAt: Date.now() })
    await stepChanged(recipeId, name)
  }

  /** Deletes the code of a step. The character writes it again at the next run. */
  async function removeStep(recipeId: string, name: string) {
    await recipeLocalsRepo.remove(recipeId, name)
    await stepChanged(recipeId, name)
  }

  // The folder of a recipe goes with the recipe.
  watch(() => recipes.recipes.map(recipe => recipe.id), (now, before) => {
    for (const id of before.filter(id => !now.includes(id)))
      scripts.removeFiles(id).catch(error => console.warn('[cards] The files of a recipe stayed:', errorMessageFrom(error)))
  })

  /** See `CardScripts.removeAllFiles`. */
  async function removeAllFiles() {
    await scripts.removeAllFiles()
  }

  /** Gives the scripts of the cards this computer. Returns the function that takes it back. */
  function provideDevice(device: CardDevice) {
    return scripts.provideDevice(device)
  }

  /** Starts the timers again on a newer turn after another context gave them back. See `withScheduler`. */
  async function retryTimers() {
    if (owner?.owning && !scheduler && !starting)
      await startTimers()
  }

  /**
   * Whether a record of a part belongs to its recipe as the recipe runs now: a timer or a question. The recipe is usable,
   * and the card made the record since the recipe last turned on. A recipe that the owner turned off and on does not
   * bring back its old timers and questions. The turns are ids, not times, so a change of the clock of the device does
   * not mix them up.
   */
  function ofRecipeNow(record: CardPlace & CardPartSnapshot) {
    const found = cardOfKind(recipes.usable, record.kind)
    return Boolean(found) && (found?.recipe.enabledId === undefined || record.enabledId === found.recipe.enabledId)
  }

  /**
   * The part that a timer notifies, while it takes events. A part is `gone` only when that is sure: its session was
   * deleted or archived, or its session loaded without the part. While the index of the sessions or the session does
   * not load, it is `unknown`, and the timer waits for the next start.
   */
  async function partOfTimer(place: CardPlace): Promise<{ part: ChatSlicesPart } | 'gone' | 'ended' | 'unknown'> {
    if (!sessions.index)
      return 'unknown'
    const meta = sessions.sessionMetas[place.sessionId]
    if (!meta || meta.archivedAt !== undefined)
      return 'gone'
    if (!sessions.getSessionMessagesIfLoaded(place.sessionId) && !await sessions.loadSession(place.sessionId))
      return sessions.index && !sessions.sessionMetas[place.sessionId] ? 'gone' : 'unknown'
    // A write of the part that a quit cut off lands first, so the timer reads the state that its event left.
    if (await completeWrites(place))
      return 'unknown'
    const messages = sessions.getSessionMessagesIfLoaded(place.sessionId) ?? []
    // A part that its card ended is no part that is gone: its activity is over, so no new part takes its timers.
    const message = messages.find(entry => entry.id === place.messageId)
    const slice = message?.role === 'assistant' ? message.slices?.find(entry => entry.type === 'part' && entry.id === place.partId) : undefined
    if (slice?.type === 'part' && slice.ended)
      return 'ended'
    const part = livePartOf(messages, place.messageId, place.partId, partRunner())
    return part ? { part } : 'gone'
  }

  /**
   * The place of a part of the ledger now. When the part is gone, a new part of the card shows in the conversation that
   * the character uses now, with the data, the state, and the text that the record keeps. Every record of the old part
   * moves to it. `visible` moves a part of a hidden session too, for a question that the owner must see. `unknown`
   * keeps every record as it is for the next start, and the owner can remove one in the list.
   */
  async function placeOfRecord(record: CardPlace & CardPartSnapshot, visible = false): Promise<CardPlace | 'ended' | 'unknown'> {
    const place = placeOf(record)
    const found = await partOfTimer(place)
    if (found === 'unknown')
      return 'unknown'
    // The end of a part drops its records. A crash between the store of the end and the drop leaves them here.
    if (found === 'ended') {
      await inLedger(ledger => removePart(ledger, place))
      return 'ended'
    }
    if (found !== 'gone' && (!visible || !sessions.sessionMetas[place.sessionId]?.hidden))
      return place
    settle(place)
    let sessionId: string | undefined
    try {
      if (record.characterId)
        sessionId = await sessions.ensureCharacterSession(record.characterId)
    }
    catch (error) {
      console.warn('[cards] A timer found no conversation for a new card:', error)
    }
    // The index of the sessions can load again while the conversation loads.
    if (!sessionId || !sessions.index || !scheduler)
      return 'unknown'
    const fresh = { sessionId, messageId: nanoid(), partId: nanoid(), kind: place.kind }
    await sessions.storeMessage(sessionId, {
      id: fresh.messageId,
      role: 'assistant',
      content: '',
      slices: [{ type: 'part', id: fresh.partId, kind: place.kind, data: record.data, text: record.text ?? '', ...(record.state !== undefined ? { state: record.state } : {}), ...(partRunner() ? { runner: partRunner() } : {}) }],
      tool_results: [],
      createdAt: Date.now(),
    })
    const moved = await inLedger(ledger => movePart(ledger, place, fresh, record.characterId))
    return moved ? fresh : 'unknown'
  }

  /** Brings the questions of a part that the owner cannot see to a new part of the card in a chat that the owner sees. */
  function moveQuestionsOf(current: CardTimerScheduler, key: string) {
    return current.serial(async () => {
      const question = (await current.read()).questions?.find(record => cardPlaceKey(record) === key)
      if (question)
        await placeOfRecord(question, true)
    })
  }

  // NOTICE:
  // The release before named timers kept one nameless timer per part, and the part kept it in `wake`.
  // The start names such entries once.
  // Source: `CardWakeIndex` and `ChatPartWake` before this change.
  // Removal condition: one release after named timers ship. Then make `CardTimerEntry.name` required.
  /**
   * Gives a name and a chain to a timer that a part keeps in its `wake`. It waits while the part is `unknown`, so the
   * timer waits for the next start. A part that is surely gone drops it.
   */
  async function nameOldTimer(current: CardTimerScheduler, timer: CardTimerEntry) {
    const key = cardTimerKey(timer)
    const found = await partOfTimer(timer)
    if (found === 'unknown')
      return
    const raw = typeof found === 'string' ? undefined : toRaw(found.part)
    const wake = raw?.wake
    await current.change((ledger) => {
      ledger.entries = ledger.entries.filter(record => cardTimerKey(record) !== key)
      if (!raw || !wake)
        return
      ledger.entries.push({
        ...timer,
        name: wake.name,
        value: wake.value,
        at: wake.at,
        data: raw.data,
        state: raw.state,
        text: raw.text,
        characterId: sessions.sessionMetas[timer.sessionId]?.characterId,
        chain: timer.chain ?? nanoid(),
      })
    })
  }

  /** The ids of the questions and the work whose refusal runs in this context now, so a second look skips them. */
  const refusing = new Set<string>()

  /**
   * Runs a refusal that the ledger keeps a record for, then drops the record, so a quit before the card took the
   * refusal leaves the record for the next start. A refusal that runs already runs once.
   */
  function refuseThenDrop(id: string, place: CardPlace, refuse: () => Promise<unknown>, drop: (ledger: CardLedger) => void) {
    return async () => {
      if (refusing.has(id))
        return
      refusing.add(id)
      try {
        await refuse()
        await inLedger(drop)
        settle(place)
      }
      finally {
        refusing.delete(id)
      }
    }
  }

  /** Runs the refusals that a look at the ledger found, in order. */
  async function runAll(refusals: Array<() => Promise<void>>) {
    for (const refusal of refusals)
      await refusal().catch(error => console.warn('[cards] A refusal did not reach its card:', error))
  }

  /**
   * Finds the questions whose recipe no longer declares their capability with the purpose and the code that they show.
   * Each one comes back to its card as `replaced`. It returns the refusals, and the caller runs them. A question of a
   * recipe that is off, or of an earlier turn of it, goes without an answer, as its timers do (see `ofRecipeNow`).
   */
  async function endStaleQuestions(current: CardTimerScheduler) {
    const refusals: Array<() => Promise<void>> = []
    const questions = (await current.read()).questions ?? []
    const old = new Set(questions.filter(question => !ofRecipeNow(question)).map(question => question.id))
    if (old.size)
      await current.change((ledger) => { ledger.questions = (ledger.questions ?? []).filter(record => !old.has(record.id)) })
    for (const question of questions) {
      const found = cardOfKind(recipes.usable, question.kind)
      if (!found || old.has(question.id) || question.use.kind === 'check' || (purposeOf(found.recipe, question.use.kind) === question.purpose && await moduleHashOf(found.recipe) === question.module))
        continue
      const place = placeOf(question)
      refusals.push(refuseThenDrop(question.id, place, () => schedulerHost.runtime(place, question.run).decide(question, 'once', false), (ledger) => {
        takeQuestion(ledger, question.id)
      }))
    }
    return refusals
  }

  /**
   * The work of contexts that left the coordination gets no answer. The fire of a timer that a context left leaves the
   * ledger now and fires again. A call goes back to its card as `replaced`, so a card does not wait for it. It returns
   * the refusals, and the caller runs them.
   */
  async function dropLeftWork(current: CardTimerScheduler) {
    const participants = owner?.participants ?? new Set<string>()
    const ran = await current.change((ledger) => {
      const left = (ledger.work ?? []).filter(record => record.context !== contextId && !participants.has(record.context) && !refusing.has(record.id))
      const calls = left.filter(record => record.operation !== 'fire' && record.operation !== 'answer' && record.event)
      ledger.work = (ledger.work ?? []).filter(record => !left.includes(record) || calls.includes(record))
      return calls
    })
    return (ran === 'stale' ? [] : ran.result).map((work) => {
      const place = placeOf(work)
      return refuseThenDrop(work.id, place, async () => {
        if (work.operation === 'run')
          await cutOffCalls(place)
        return runtimeOf(place).runtime.refuse(work.event!, 'replaced', work.from)
      }, (ledger) => {
        endWorkOf(ledger, work.id)
      })
    })
  }

  /** Marks the calls of a part that ran when their context left. Nobody knows how they ended. */
  async function cutOffCalls(place: CardPlace) {
    const calls = (await loadedPart(place))?.calls?.filter(call => call.state === 'running' || call.state === 'waiting') ?? []
    if (calls.length)
      await sessions.storePartCalls(place.sessionId, place.messageId, place.partId, calls.map(call => ({ ...toRaw(call), state: 'unknown' })))
  }

  /** The coordination changed while this context runs the timers. */
  async function afterCoordination() {
    const current = scheduler
    if (!current)
      return
    await runAll(await dropLeftWork(current))
    // Another context gave the timers back with a newer turn. This context takes the next one while no other context
    // holds the role.
    const { epoch: newest } = await current.read()
    if (scheduler === current && newest !== turnOf.get(current) && mayRestart())
      await startTimers()
  }

  /**
   * Starts the timers of the profile in this context: it takes the next turn in the ledger, so the context that ran
   * them before changes nothing more, and runs a new scheduler on it. It stores the writes of parts that a quit cut off,
   * and drops what the ledger keeps for nobody. A due timer fires at once, and each question shows again. A start that
   * fails keeps its reason in `timersProblem`, and `retryTimers` starts again.
   */
  function startTimers() {
    const attempt = ++starts
    /** The scheduler of this start, so a failure stops it and a retry finds no scheduler. */
    let created: CardTimerScheduler | undefined
    /** The refusals that this start found. They run after it, because their writes wait for the end of the start. */
    const refusals: Array<() => Promise<void>> = []
    const start = (async () => {
      scheduler?.stop()
      scheduler = undefined
      // The index of the sessions loads while the app starts. The recipes read again, because a timer whose recipe is not
      // in the list leaves, and a list from an earlier read can be old. A read that fails keeps the ledger as it is.
      await until(() => sessions.isReady && Boolean(sessions.index)).toBe(true)
      await recipes.ready()
      await recipes.load()
      if (!owner?.owning || attempt !== starts)
        return false
      const { turn, runner } = await ledgerRepo.transact((ledger) => {
        ledger.epoch = (ledger.epoch ?? 0) + 1
        ledger.runner ??= nanoid()
        return { turn: ledger.epoch, runner: ledger.runner }
      })
      if (!owner.owning || attempt !== starts)
        return false
      runnerId.value = runner
      const next = new CardTimerScheduler(ledgerOfTurn(turn), schedulerHost)
      created = next
      turnOf.set(next, turn)
      await completeWrites()
      for (const timer of (await next.read()).entries) {
        if (!ofRecipeNow(timer))
          await next.change((ledger) => { ledger.entries = ledger.entries.filter(record => cardTimerKey(record) !== cardTimerKey(timer)) })
        else if (timer.name === undefined)
          await nameOldTimer(next, timer)
      }
      refusals.push(...await dropLeftWork(next), ...await endStaleQuestions(next))
      if (attempt !== starts) {
        next.stop()
        return false
      }
      scheduler = next
      timersProblem.value = undefined
      // A script lives in the context that ran it, so the names of an earlier context name no script that runs.
      running.value = Object.fromEntries(Object.entries(running.value).filter(([key]) => runtimes.has(key)))
      await next.start()
      // A character that came back while no context ran the timers brings its timers back now, and so does new code.
      if (characters.ready)
        void next.recover(timer => timer.stalled === 'character' && characters.cards.has(characterOfTimer(timer) ?? ''))
      void recoverChangedCode(next)
      return true
    })().catch((error) => {
      created?.stop()
      if (created && scheduler === created)
        scheduler = undefined
      timersProblem.value = errorMessageFrom(error) ?? 'The timers did not start.'
      console.warn('[cards] The timers did not start:', error)
      return false
    }).finally(() => {
      if (starting === start)
        starting = undefined
    })
    starting = start
    // After the start, the cards get their refusals in order, and the questions that the owner cannot see move.
    void start.then(async (started) => {
      const mine = created
      if (!started || !mine || scheduler !== mine)
        return
      await runAll(refusals)
      if (scheduler === mine)
        moveHiddenQuestions(mine)
    })
    return start
  }

  /**
   * Stops the timers in this context when another context runs them. The ledger keeps them, their questions, and the
   * work of the calls on their way for that context. A call on its way finishes, and its answer runs there.
   */
  function stopTimers() {
    scheduler?.stop()
    scheduler = undefined
    starting = undefined
    for (const { runtime } of runtimes.values())
      runtime.release()
    runtimes.clear()
  }

  /**
   * Stops a timer that a list shows, or removes a stalled one. A stop outside the card stops the chain of the timer, so
   * the other members of its chain, its questions, and its work go in the same change of the ledger. The card gets the
   * event of each member with `{ stopped: true }`, the named one first. The events bring no calls and set no timer, as
   * a refusal does not. A row of a next time that waits refuses its question, and stops its chain too. `recipeId` limits
   * the stop to the timers of one recipe, for a recipe that runs in its own session. See {@link CardTimerStop}.
   */
  async function stopTimer(key: string, recipeId?: string): Promise<CardTimerStop> {
    const ran = await inLedger((ledger) => {
      let record: (CardPlace & CardPartSnapshot) | undefined
      let name: string | undefined
      let chain: string | undefined
      let question: CardQuestion | undefined
      if (key.startsWith(QUESTION_ROW)) {
        question = (ledger.questions ?? []).find(entry => entry.id === key.slice(QUESTION_ROW.length))
        record = question
        name = question?.event
        chain = question && questionChain(question)
      }
      else {
        const timer = ledger.entries.find(entry => cardTimerKey(entry) === key)
        record = timer
        name = timer?.name
        chain = timer?.chain
      }
      if (!record || (recipeId !== undefined && recipeIdOfCardKind(record.kind) !== recipeId))
        return undefined
      const place = placeOf(record)
      if (question)
        takeQuestion(ledger, question.id)
      else
        ledger.entries = ledger.entries.filter(entry => cardTimerKey(entry) !== key)
      const others = chain ? removeChain(ledger, place, chain).filter(other => other !== name) : []
      return { record: structuredClone(record), name, others }
    })
    if (!ran)
      return { status: 'not-running' }
    const stopped = ran.result
    if (!stopped)
      return { status: 'not-found' }
    const { record, name, others } = stopped
    if (name === undefined)
      return { status: 'stopped', card: 'gone', alsoStopped: [] }
    const place = placeOf(record)
    const host = hostOf(place)
    await host.load?.()
    const live = host.read() !== undefined
    const archived = live ? undefined : await archivedPartOf(place)
    const runtime = live ? runtimeOf(place).runtime : new CardPartRuntime(snapshotHost(place, record, archived))
    const results = await Promise.all([name, ...others].map(each => runtime.dispatch({ name: each, value: { stopped: true } }, 'answer', { quiet: true, endsTimer: true })))
    if (live)
      settle(place)
    let card: 'notified' | 'gone' | 'failed' = 'gone'
    if (results.some(result => result.status !== 'done'))
      card = 'failed'
    else if (live || archived !== undefined)
      card = 'notified'
    return { status: 'stopped', card, alsoStopped: others }
  }

  /**
   * The host of a part that takes no events because its chat is archived or deleted, for the stop of its timers. It
   * reads the part in the archived chat, or else the part as the ledger keeps it. The part in an archived chat and the
   * records of the part keep what the events write, so the card shows the stop when its chat comes back or a new part
   * of the card shows. Every effect applies as on a live part. The events of a stop make no calls.
   */
  function snapshotHost(place: CardPlace, record: CardPartSnapshot, archived: ChatSlicesPart | undefined): CardPartHost {
    let view: CardPartView | undefined = archived
      ? { data: archived.data, state: archived.state, text: archived.text, rev: archived.rev }
      : { data: record.data, state: record.state, text: record.text ?? '' }
    return {
      ...hostOf(place),
      load: undefined,
      forget: undefined,
      read: () => view,
      apply: async (change, work) => {
        if (!view)
          return undefined
        const snapshot = snapshotOf(place, view, change)
        const write = archived ? writeOf(place, change, snapshot) : undefined
        const applied = await applyChange(place, change, work, snapshot, write)
        if (applied && 'stopped' in applied)
          view = change.ended ? undefined : { data: snapshot.data, state: snapshot.state, text: snapshot.text ?? '', rev: write?.rev ?? view.rev }
        return applied
      },
    }
  }

  /** The part that `place` names in an archived chat of the profile, while its card did not end it. */
  async function archivedPartOf(place: CardPlace) {
    if (!sessions.index || sessions.sessionMetas[place.sessionId]?.archivedAt === undefined)
      return undefined
    if (!sessions.getSessionMessagesIfLoaded(place.sessionId) && !await sessions.loadSession(place.sessionId))
      return undefined
    return livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId, partRunner())
  }

  /**
   * The parts that the reply of a turn shows, by the id of the turn, until the reply is stored. The model can send them
   * events in the same turn. Each event waits until the reply is stored, because the runtime reads and writes stored
   * parts. The turn and the store of its reply run in this context, so these functions run here without sync.
   */
  const replies = new Map<string, Array<{ partId: string, kind: string, events: CardEvent[] }>>()

  /**
   * Notes a part that the reply of a turn shows, after this context knows the id of its ledger, so the stored part
   * records the device that runs it. It rejects when the ledger does not read.
   */
  async function showInReply(turnId: string, partId: string, kind: string) {
    await ensureRunner()
    replies.set(turnId, [...(replies.get(turnId) ?? []), { partId, kind, events: [] }])
  }

  /** The parts that the reply of a turn shows and has not stored yet, in the order that they show. */
  function partsInReply(turnId: string): readonly { partId: string, kind: string }[] {
    return replies.get(turnId) ?? []
  }

  /** Keeps an event of the model for a part of the reply of a turn, until the reply is stored. */
  function dispatchAfterReply(turnId: string, partId: string, event: CardEvent) {
    replies.get(turnId)?.find(part => part.partId === partId)?.events.push(event)
  }

  /**
   * Runs the events that wait for the stored reply of a turn, in order, as events of the model.
   */
  async function settleReply(sessionId: string, turnId: string) {
    const parts = replies.get(turnId)
    replies.delete(turnId)
    const messages = sessions.getSessionMessagesIfLoaded(sessionId) ?? []
    for (const part of parts ?? []) {
      const message = messages.findLast(entry => entry.role === 'assistant' && entry.slices?.some(slice => slice.type === 'part' && slice.id === part.partId))
      if (!message?.id)
        continue
      // The reply ended, so no model reads the results of these events. Their asks and reports go out from the host. The
      // turn runs here, and the events go to the context of the cards.
      const place = { sessionId, messageId: message.id, partId: part.partId, kind: part.kind }
      for (const event of part.events)
        await store().dispatch(place, event, 'model', { afterReply: true })
    }
  }

  /** Drops the parts of a turn that ended without a stored reply, with the events that waited for it. */
  function dropReply(turnId: string) {
    replies.delete(turnId)
  }

  /** Listens to the reports of the cards. Returns the function that stops it. */
  function onReport(listener: (report: CardReport) => Promise<string | undefined>) {
    reportListeners.add(listener)
    return () => reportListeners.delete(listener)
  }

  /** Listens to what the cards play on the character. Returns the function that stops it. */
  function onAct(listener: (act: CardAct) => void) {
    actListeners.add(listener)
    return () => actListeners.delete(listener)
  }

  return { held, running, stepsChanged, ensureRunner, timers, timersReady, timersProblem, runnerId, partRunner, dispatch, decide, stopScript, waitingSteps, answerStep, stepsOf, rejectCode, saveStep, removeStep, removeAllFiles, provideDevice, stopTimer, retryTimers, applyPart, endWork, takeCall, endFire, onReport, onAct, showInReply, partsInReply, dispatchAfterReply, settleReply, dropReply }
}, {
  synced: {
    // The runtimes, their calls, the ledger, and the clock live in the one context that holds `card-timers`, so each
    // part runs once and each timer fires once.
    actions: {
      dispatch: inTimerOwner,
      decide: inTimerOwner,
      stopScript: inTimerOwner,
      rejectCode: inTimerOwner,
      saveStep: inTimerOwner,
      removeStep: inTimerOwner,
      removeAllFiles: inTimerOwner,
      stopTimer: inTimerOwner,
      retryTimers: inTimerOwner,
      applyPart: inTimerOwner,
      endWork: inTimerOwner,
      takeCall: inTimerOwner,
      endFire: inTimerOwner,
    },
    state: true,
  },
})
