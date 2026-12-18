import type { SyncedPiniaCoordination } from 'pinia-plugin-synced'

import type { Emotion } from '../../constants/emotions'
import type { CardLedger, CardPartSnapshot, CardPlace, CardQuestion, CardSource, CardTimerEntry, CardTimerStall } from '../../libs/bubble-cards/card-ledger'
import type { CardDispatchOptions, CardDispatchResult, CardEventOrigin, CardHeld, CardHeldUse, CardPartChange, CardPartHost, CardPartView } from '../../libs/bubble-cards/part-runtime'
import type { CardEvent } from '../../libs/bubble-cards/script'
import type { ChatSlicesPart } from '../../types/chat'
import type { Recipe } from '../recipes'

import { until } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia } from 'pinia'
import { hasInjectionContext, inject, onScopeDispose, ref, toRaw, watch } from 'vue'

import { CardLedgerRepo } from '../../database/repos/card-ledger.repo'
import { recipeIdOfCardKind } from '../../libs/bubble-cards'
import { fetchForCard } from '../../libs/bubble-cards/card-fetch'
import { addQuestion, answerQuestion, applyTimers, cardPlaceKey, cardTimerKey, movePart, placeOf, questionChain, removeChain, removePart, shownQuestions, sourceOf, takeQuestion, workAlive } from '../../libs/bubble-cards/card-ledger'
import { storedFor } from '../../libs/bubble-cards/card-storage'
import { CardTimerClock } from '../../libs/bubble-cards/card-timers'
import { CardPartRuntime, heldUseOf, livePartOf, timerEvent } from '../../libs/bubble-cards/part-runtime'
import { keepRecipeScripts, recipeScriptOf } from '../../libs/bubble-cards/recipe-scripts'
import { sha256Hex } from '../../libs/file-transfer/transfer'
import { injectKeyPiniaSynced, syncedRoles } from '../../libs/pinia/synced-context'
import { useAiriCardStore } from '../modules/airi-card'
import { useRecipeStorageStore } from '../recipe-storage'
import { useRecipesStore } from '../recipes'
import { useCardAsk } from './card-ask'
import { useChatSessionStore } from './session-store'

export type { CardPlace }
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
   * A next time that a timer asked for and that waits for the owner to allow it on the card. The row is the question,
   * and a stop of it refuses the question.
   */
  asking?: { name: string, at: number, every?: string }
  /** The other timers of its chain, which a stop of it stops too. */
  stopsWith?: string[]
}

/**
 * What a stop of a timer did. `not-running`: no context runs the timers at the moment, for example while another one
 * takes them over. `not-found`: no timer of the recipe has the key. `stopped`: the timer and the other timers of its
 * chain, `alsoStopped`, are gone, and `card` says what its card did with the stop: `notified` when a part of the card
 * keeps the result, `gone` when its chat is deleted, and `failed` when its script failed on the stop.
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

/** How the fire of a timer ended. `handed` leaves the timer for the context that runs the timers now. */
type CardFireOutcome = 'done' | 'missed' | 'failed' | 'handed'

/** A timer whose name the ledger knows. Only these arm. */
type NamedTimer = CardTimerEntry & { name: string }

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

/** The SHA-256 of the module of a recipe, so a question kept across a restart knows the code that asked it. */
function moduleHashOf(recipe: Recipe) {
  return sha256Hex(new Blob([recipe.module ?? '']))
}

/**
 * The routed actions run only in the context that holds `card-timers`, which keeps the ledger and fires its timers.
 * Without a holder they fail, and the runtimes hand on their own writes after a holder comes.
 */
const inTimerOwner = { roles: [syncedRoles.cardTimers], fallback: 'reject' as const }

/**
 * Whether the context `self` runs the cards and the timers. Each context reads the same coordination, so one context
 * runs them: the leader when it holds the speech player role, else the first holder by id, else the leader. So a Stage
 * plays the lines of the cards when one runs. A context that lost the leader, for example after a sleep, still picks
 * the first holder, so the holder of a Stage and the leader agree. Without a leader and a holder, none runs them.
 */
function ownsTimers({ leaderId, participants }: SyncedPiniaCoordination, self: string) {
  const holds = (participant: SyncedPiniaCoordination['participants'][number]) => participant.roles.includes(syncedRoles.speechPlayer)
  const runner = participants.find(participant => participant.id === leaderId && holds(participant)) ?? participants.find(holds)
  if (runner)
    return runner.id === self
  return leaderId !== undefined && leaderId === self
}

/**
 * The runtime of the recipe cards in the chat. It owns every part that takes events: it runs their events through the
 * card scripts and runs their asks and fetches, also while no window shows the part. A view only draws a part and
 * sends the events of the hand here.
 *
 * It also owns the timers of the cards. Every timer, every question that waits for the owner, and every piece of work
 * of a card lives in the ledger of the chat space (see `card-ledger.ts`), in the database of the profile. Each change
 * runs in one transaction with the turn of this context, so a context that gave the cards away changes nothing more.
 * The clock and the lists follow the ledger after each change. A restart or a change of context reads the ledger again,
 * and a question shows again without the event that asked it.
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

  /** The question that each part shows, by the key of its place. Only the context of the runtimes writes it. */
  const held = ref<Record<string, CardHeldUse>>({})
  /** The timers of the profile and the next times that wait, for the lists. Only the context of the runtimes writes it. */
  const timers = ref<CardTimerView[]>([])
  /** Whether a context published the timers since the start, so a list tells "no timers" from "not read yet". */
  const timersReady = ref(false)

  /** The runtime of each part, with the kind of its card. */
  const runtimes = new Map<string, { runtime: CardPartRuntime, host: CardPartHost, kind: string }>()
  const reportListeners = new Set<(report: CardReport) => void>()
  const actListeners = new Set<(act: CardAct) => void>()

  /** The ledger of each chat space. A profile has one. */
  const ledgers = new Map<string, CardLedgerRepo>()
  function ledgerOf(userId: string) {
    let ledger = ledgers.get(userId)
    if (!ledger) {
      ledger = new CardLedgerRepo(userId)
      ledgers.set(userId, ledger)
    }
    return ledger
  }
  /** The timers that wait, as the clock of this context arms them from the ledger, by key with their time. */
  const clock = new CardTimerClock()
  const armed = new Map<string, number>()
  let timersUserId: string | undefined
  /** The turn that this context took in the ledger when it started to run the timers. */
  let epoch: number | undefined
  /** The start of the timers in this context, while it runs. A change of the ledger waits for it. */
  let resuming: Promise<void> | undefined
  /** Whether the coordination gives the timers to this context now. See `ownsTimers`. */
  let owning = false
  /** Gives up the role `card-timers`, which this context holds while it runs the timers. */
  let releaseTimerRole: (() => void) | undefined
  /**
   * The fires of timers run one at a time, so two timers of a part that is gone move it to one new part. Each fire reads
   * its timer from the ledger when it runs, because the part writes its state there after the timer was armed.
   */
  let fires: Promise<void> = Promise.resolve()
  /**
   * The timers whose part is not known now, by key with their time, for example while a session does not load. They wait
   * for the next start of the timers in this context, so the clock does not fire them again at once.
   */
  const waitingStart = new Map<string, number>()
  /** Whether a context held `card-timers` in the coordination that this context read last. */
  let cardsRun = false
  /** The events that released runtimes hand on, until a context holds `card-timers`. */
  const waitingForCards: Array<() => void> = []
  /** The contexts in the coordination that this context read last. Work of a context that left gets no answer. */
  let participants = new Set<string>()

  const synced = hasInjectionContext() ? inject(injectKeyPiniaSynced, undefined) : undefined
  /** The id of this context in the work of the ledger. */
  const contextId = synced?.participantId ?? nanoid()

  /**
   * Resolves when a context runs the cards. The role moves between two contexts in two steps, and none holds it while a
   * leader is elected, so an event that a released runtime hands on waits for the next holder.
   */
  function whenCardsRun() {
    return owning || cardsRun ? Promise.resolve() : new Promise<void>(resolve => waitingForCards.push(resolve))
  }

  /**
   * Runs a routed action of this store for a runtime, after a context holds `card-timers`. A holder that leaves before
   * the action reaches it makes the action fail, and the action goes to the next holder.
   */
  async function toCards<T>(call: () => Promise<T>): Promise<T> {
    for (;;) {
      await whenCardsRun()
      try {
        return await call()
      }
      catch (error) {
        if (cardsRun)
          throw error
      }
    }
  }

  /**
   * Runs `run` on the ledger of the chat space that this context runs, in one transaction, and then arms the clock and
   * shows the lists as the ledger is now. It returns undefined when this context does not run the timers of `userId`,
   * or when the ledger has a newer turn, because another context took the timers.
   */
  async function inLedger<T>(userId: string, run: (ledger: CardLedger) => T): Promise<{ result: T } | undefined> {
    const turn = epoch
    if (timersUserId !== userId || turn === undefined)
      return undefined
    const ran = await ledgerOf(userId).transact((ledger) => {
      if (ledger.epoch !== turn)
        return undefined
      return { result: run(ledger), ledger: structuredClone(ledger) }
    })
    if (!ran || epoch !== turn)
      return undefined
    follow(userId, ran.ledger)
    return { result: ran.result }
  }

  /**
   * The chat space whose timers this context runs. A change that comes while the timers start, for example a press
   * right after the app opened, waits for the start.
   */
  async function timersUser() {
    if (epoch === undefined && resuming)
      await resuming
    return timersUserId
  }

  /** Arms the clock and shows the lists as the ledger is now. */
  function follow(userId: string, ledger: CardLedger) {
    // A timer whose fire runs has work in the ledger. It fires again only after that work ends.
    const firing = new Set((ledger.work ?? []).flatMap(work => work.kind === 'fire' && work.from ? [cardTimerKey({ ...work, name: work.from.name })] : []))
    const due = new Map(ledger.entries.filter(entry => armable(entry) && !firing.has(cardTimerKey(entry)) && waitingStart.get(cardTimerKey(entry)) !== entry.at).map(entry => [cardTimerKey(entry), entry.at] as const))
    for (const [key, at] of due) {
      if (armed.get(key) === at)
        continue
      armed.set(key, at)
      const turn = epoch
      clock.arm(key, at, (missed) => {
        armed.delete(key)
        fires = fires.then(() => fireTimer(userId, key, missed, turn)).catch(error => console.warn('[cards] A timer did not fire:', error))
      })
    }
    for (const key of armed.keys()) {
      if (!due.has(key)) {
        clock.disarm(key)
        armed.delete(key)
      }
    }
    publish(ledger)
  }

  /** Shows the timers, the next times that wait, and the questions of the parts in every window. */
  function publish(ledger: CardLedger) {
    const chainNames = (record: CardPlace, chain: string | undefined, self: string) => chain
      ? ledger.entries.filter(entry => cardPlaceKey(entry) === cardPlaceKey(record) && entry.chain === chain && entry.name !== undefined && entry.name !== self).map(entry => entry.name!)
      : []
    const rows: CardTimerView[] = ledger.entries.flatMap((timer) => {
      if (timer.name === undefined)
        return []
      const stopsWith = chainNames(timer, timer.chain, timer.name)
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
      const stopsWith = chainNames(question, questionChain(question), name)
      rows.push({
        key: `${QUESTION_ROW}${question.id}`,
        recipeId: recipeIdOfCardKind(question.kind),
        name: question.from?.name ?? name,
        at: timer.at,
        sessionId: question.sessionId,
        ...(question.text !== undefined ? { text: question.text } : {}),
        asking: { name, at: timer.at, ...(timer.every ? { every: timer.every } : {}) },
        ...(stopsWith.length ? { stopsWith } : {}),
      })
    }
    timers.value = rows
    held.value = Object.fromEntries([...shownQuestions(ledger)].map(([key, question]) => [key, heldUseOf(question)]))
    timersReady.value = true
  }

  // A recipe that the owner turns off or deletes frees its module and loses its timers, its questions, and its work.
  // Its parts take no events until it is back. The list is empty before the first read, so only a recipe that was in it
  // can leave.
  watch(() => recipes.usable.map(recipe => [recipe.id, recipe.module ?? ''] as const), (now, before) => {
    const ids = new Set(now.map(([id]) => id))
    keepRecipeScripts(ids)
    const old = new Map(before ?? [])
    const left = new Set([...old.keys()].filter(id => !ids.has(id)))
    const changed = new Set(now.filter(([id, module]) => old.has(id) && old.get(id) !== module).map(([id]) => id))
    // The calls of its cards stop too, so an answer on its way cannot set a timer after the recipe turns on again.
    for (const [key, entry] of runtimes) {
      if (!left.has(recipeIdOfCardKind(entry.kind)))
        continue
      entry.runtime.dispose()
      runtimes.delete(key)
    }
    const userId = timersUserId
    if (!userId)
      return
    if (left.size) {
      const gone = (record: CardPlace) => left.has(recipeIdOfCardKind(record.kind))
      void inLedger(userId, (ledger) => {
        ledger.entries = ledger.entries.filter(record => !gone(record))
        ledger.questions = (ledger.questions ?? []).filter(record => !gone(record))
        ledger.work = (ledger.work ?? []).filter(record => !gone(record))
      })
    }
    // A change of the code brings back the timers whose event failed, because the new code can run it.
    if (changed.size)
      recoverTimers(userId, timer => timer.stalled === 'failed' && changed.has(recipeIdOfCardKind(timer.kind)))
  })

  // A question shows on its part. When the chat of the part is archived or deleted, the question comes back at once on a
  // new part of the card, as a fire of a timer of the part brings it.
  watch(() => Object.keys(held.value).filter((key) => {
    const meta = sessions.sessionMetas[key.split('/')[0]]
    return meta ? meta.archivedAt !== undefined : sessions.isReady
  }).join('\n'), (keys) => {
    const userId = timersUserId
    if (!userId || !keys)
      return
    for (const key of keys.split('\n'))
      void moveQuestionsOf(userId, key)
  })

  // A question shows the purpose and runs the code of its recipe from the moment the card asked. A change of either
  // ends it at once, so the owner never answers a question about a purpose or code that is gone.
  watch(() => recipes.usable.map(recipe => JSON.stringify([recipe.id, recipe.module ?? '', recipe.permissions?.map(permission => [permission.kind, permission.purpose]) ?? []])).join('\n'), () => {
    if (timersUserId)
      void endStaleQuestions(timersUserId).catch(error => console.warn('[cards] A question of an old recipe did not end:', error))
  })

  /** The character of a timer: the one of its chat, or the one that it kept when its chat was gone. */
  function characterOfTimer(timer: CardTimerEntry) {
    return sessions.sessionMetas[timer.sessionId]?.characterId ?? timer.characterId
  }

  // A character that comes back from the bin brings back the timers that stalled because it was deleted.
  watch(() => characters.ready ? [...characters.cards.keys()] : [], (ids) => {
    if (timersUserId && ids.length)
      recoverTimers(timersUserId, timer => timer.stalled === 'character' && ids.includes(characterOfTimer(timer) ?? ''))
  })

  /** The part that `place` names in the chat, while it takes events. An archived chat takes none. */
  function livePart(place: CardPlace, userId: string | undefined) {
    if (userId === undefined || sessions.index?.userId !== userId || sessions.sessionMetas[place.sessionId]?.archivedAt !== undefined)
      return undefined
    return livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId)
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
   * The host of a part in the chat space `userId`. Before the index of the sessions loads, the part reads as gone, and
   * its runtime stops without a change to its timers. Its changes of the ledger go to the context of the timers.
   */
  function hostOf(place: CardPlace, userId: string | undefined): CardPartHost {
    const key = cardPlaceKey(place)
    // The owner reads the usable recipes at each call, so an edit of the recipe reaches a part that lives on.
    const owner = () => cardOfKind(recipes.usable, place.kind)
    const store = () => useCardRuntimeStore(pinia)
    return {
      // A wake can fire in a session that no window opened since the start, so the runtime loads it first.
      load: async () => {
        if (userId !== undefined && sessions.index?.userId === userId && !sessions.getSessionMessagesIfLoaded(place.sessionId) && sessions.sessionMetas[place.sessionId])
          await sessions.loadSession(place.sessionId)
      },
      script: async () => {
        const found = owner()
        return found && { script: await recipeScriptOf(found.recipe), card: found.card }
      },
      read: () => livePart(place, userId),
      // A part that is gone keeps its timers: the next one shows a new part of the card.
      forget: () => {
        runtimes.delete(key)
      },
      forward: (event, origin, options) => toCards(() => store().dispatch(place, event, origin, options)),
      apply: (change, work) => toCards(() => store().applyPart(place, change, work)),
      hold: (use, work) => toCards(() => store().holdUse(place, use, work)),
      allowAlways: async (kind) => {
        const found = owner()
        if (found)
          await recipes.setPermissionAllowed(found.recipe.id, kind, true)
      },
      begin: (kind, event, from, parent) => toCards(() => store().beginWork(place, kind, event, from, parent, contextId)),
      end: work => toCards(() => store().endWork(work)),
      capability: (kind) => {
        const permission = owner()?.recipe.permissions?.find(entry => entry.kind === kind)
        if (!permission)
          return 'missing'
        return permission.allowed ? 'allowed' : 'ask'
      },
      purpose: kind => (owner() && purposeOf(owner()!.recipe, kind)) ?? '',
      // The storage belongs to the recipe and the chat space, so every part of the recipe in every session reads one value.
      stored: async (script) => {
        const found = owner()
        return found && userId !== undefined ? storedFor(script, await storage.load(found.recipe.id, userId)) : null
      },
      store: async (script, value) => {
        const found = owner()
        const declared = script.storage()
        if (found && userId !== undefined && declared)
          await storage.write(found.recipe.id, userId, value, declared.version)
      },
      ask: async (prompt, text, signal) => {
        const found = owner()
        if (!found)
          return { error: 'The card has no recipe.' }
        return ask({ recipe: found.recipe, sessionId: place.sessionId, card: found.card, text, prompt }, signal)
      },
      fetch: fetchForCard,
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
      const host = hostOf(place, sessions.index?.userId)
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
   * Applies a change of a part that its runtime made: the ledger keeps its timers, and the chat keeps its state and its
   * text. The timers that the event sets apply only while its work `work` is in the ledger. It returns the names of the
   * other timers that a chain stop removed, or undefined when the change did not apply.
   */
  async function applyPart(place: CardPlace, change: CardPartChange, work: string | undefined): Promise<string[] | undefined> {
    const userId = await timersUser()
    const part = userId && await loadedPart(place, userId)
    if (!userId || !part)
      return undefined
    const snapshot = snapshotOf(place, part, change)
    const ran = await inLedger(userId, ledger => applyTimers(ledger, place, change, snapshot, work === undefined || workAlive(ledger, work)))
    if (!ran)
      return undefined
    // A change of timers only leaves the part as it is, so the session is not written again.
    if ('state' in change || change.text !== undefined || change.ended)
      await sessions.storePartState(place.sessionId, place.messageId, place.partId, snapshot.state, snapshot.text ?? '', change.ended)
    return ran.result
  }

  /**
   * The part that `place` names, while it takes events. The context of the timers loads its session first, because a
   * runtime that went to another context can still write a part that this context did not open.
   */
  async function loadedPart(place: CardPlace, userId: string) {
    if (sessions.index?.userId === userId && !sessions.getSessionMessagesIfLoaded(place.sessionId) && sessions.sessionMetas[place.sessionId])
      await sessions.loadSession(place.sessionId)
    return livePart(place, userId)
  }

  /** Keeps a use that waits for the owner, with the purpose and the code of the recipe that its question shows. */
  async function holdUse(place: CardPlace, use: CardHeld, work: string | undefined) {
    const userId = await timersUser()
    const found = cardOfKind(recipes.usable, place.kind)
    const part = userId && await loadedPart(place, userId)
    const purpose = found && purposeOf(found.recipe, use.use.kind)
    if (!userId || !found || !part || purpose === undefined)
      return
    const module = await moduleHashOf(found.recipe)
    const snapshot = snapshotOf(place, part, {})
    await inLedger(userId, (ledger) => {
      if (work !== undefined && !workAlive(ledger, work))
        return
      addQuestion(ledger, { id: nanoid(), ...placeOf(place), ...snapshot, event: use.event, purpose, module, ...(use.from ? { from: use.from } : {}), use: use.use, askedAt: Date.now() })
    })
  }

  /**
   * Starts the work of a call of a part in the context `context` that runs the call, after the work `parent` of its
   * event. It returns undefined when the parent left the ledger.
   */
  async function beginWork(place: CardPlace, kind: 'ask' | 'fetch', event: string, from: CardSource | undefined, parent: string | undefined, context: string) {
    const userId = await timersUser()
    if (!userId)
      return undefined
    const ran = await inLedger(userId, (ledger) => {
      if (parent !== undefined && !workAlive(ledger, parent))
        return undefined
      const id = nanoid()
      ledger.work = [...(ledger.work ?? []), { id, ...placeOf(place), kind, event, ...(from ? { from } : {}), context }]
      return id
    })
    return ran?.result
  }

  /** Ends a piece of work: a call after its answer ran, or a use that the owner allowed. */
  async function endWork(work: string) {
    const userId = await timersUser()
    if (userId) {
      await inLedger(userId, (ledger) => {
        ledger.work = (ledger.work ?? []).filter(record => record.id !== work)
      })
    }
  }

  /**
   * The answer of the owner to the question `id`. The ledger gives the question once, so a second answer to it, for
   * example from another window, decides nothing. An answer runs the use only while the recipe still declares the
   * capability with the purpose and the code that the question showed. Otherwise the card gets `replaced`. The use runs
   * as work, so a stop of its chain before it writes drops what it sets.
   */
  async function decide(choice: 'once' | 'always' | 'deny', id: string) {
    const userId = await timersUser()
    if (!userId)
      return
    const answer = nanoid()
    const allows = choice !== 'deny'
    const question = (await inLedger(userId, ledger => answerQuestion(ledger, id, allows, answer, contextId)))?.result
    if (!question)
      return
    const place = placeOf(question)
    const found = cardOfKind(recipes.usable, place.kind)
    const purpose = found && purposeOf(found.recipe, question.use.kind)
    const current = found !== undefined && purpose === question.purpose && await moduleHashOf(found.recipe) === question.module
    try {
      await runtimeOf(place).runtime.decide(question, choice, current, answer)
    }
    finally {
      if (allows)
        await endWork(answer)
      settle(place)
    }
  }

  /**
   * Whether the recipe of a timer runs it: the recipe is usable, and the card set the timer since the recipe last turned
   * on. A recipe that the owner turned off and on does not bring back its old timers. The turns are ids, not times, so a
   * change of the clock of the device does not mix them up.
   */
  function ofRecipeNow(timer: CardTimerEntry) {
    const found = cardOfKind(recipes.usable, timer.kind)
    return Boolean(found) && (found?.recipe.enabledId === undefined || timer.enabledId === found.recipe.enabledId)
  }

  /** Whether a timer has a time to fire. A stalled timer waits for the owner instead. */
  function armable(timer: CardTimerEntry): timer is NamedTimer {
    return timer.name !== undefined && timer.stalled === undefined
  }

  /**
   * Fires again the stalled timers that `test` picks, because the cause of the stall is gone. Each fires once as a
   * missed time, so its card sets the next time and calls nothing. A cause that holds again stalls it again.
   */
  function recoverTimers(userId: string, test: (timer: CardTimerEntry) => boolean) {
    const turn = epoch
    // One timer at a time: a fire can move the timers of its part, so the next one is read from the ledger again, by
    // what a move keeps. The chain tells apart two parts with the same name and time. A timer is tried once.
    const identity = (timer: CardTimerEntry) => JSON.stringify([timer.kind, timer.name, timer.at, timer.chain ?? cardPlaceKey(timer)])
    fires = fires.then(async () => {
      const tried = new Set<string>()
      for (;;) {
        if (turn !== epoch)
          return
        const next = (await ledgerOf(userId).read()).entries.find(entry => entry.stalled !== undefined && !tried.has(identity(entry)) && test(entry))
        if (!next)
          return
        tried.add(identity(next))
        const key = cardTimerKey(next)
        await inLedger(userId, (ledger) => {
          ledger.entries = ledger.entries.map((entry) => {
            if (cardTimerKey(entry) !== key)
              return entry
            const { stalled: _, ...rest } = entry
            return rest
          })
        })
        await fireTimer(userId, key, true, turn)
      }
    }).catch(error => console.warn('[cards] A timer did not fire:', error))
  }

  /**
   * The part that a timer notifies, while it takes events. A part is `gone` only when that is sure: its session was
   * deleted or archived, or its session loaded without the part. While the index of the sessions or the session does
   * not load, it is `unknown`, and the timer waits for the next start.
   */
  async function partOfTimer(userId: string, place: CardPlace): Promise<{ part: ChatSlicesPart } | 'gone' | 'ended' | 'unknown'> {
    const current = () => sessions.index?.userId === userId
    if (!current())
      return 'unknown'
    const meta = sessions.sessionMetas[place.sessionId]
    if (!meta || meta.archivedAt !== undefined)
      return 'gone'
    if (!sessions.getSessionMessagesIfLoaded(place.sessionId) && !await sessions.loadSession(place.sessionId))
      return current() && !sessions.sessionMetas[place.sessionId] ? 'gone' : 'unknown'
    if (!current())
      return 'unknown'
    const messages = sessions.getSessionMessagesIfLoaded(place.sessionId) ?? []
    // A part that its card ended is no part that is gone: its activity is over, so no new part takes its timers.
    const message = messages.find(entry => entry.id === place.messageId)
    const slice = message?.role === 'assistant' ? message.slices?.find(entry => entry.type === 'part' && entry.id === place.partId) : undefined
    if (slice?.type === 'part' && slice.ended)
      return 'ended'
    const part = livePartOf(messages, place.messageId, place.partId)
    return part ? { part } : 'gone'
  }

  /**
   * The place of a part of the ledger now. When the part is gone, a new part of the card shows in the conversation that
   * the character uses now, with the data, the state, and the text that the record keeps. Every record of the old part
   * moves to it. `unknown` keeps every record as it is for the next start, and the owner can remove one in the list.
   */
  async function placeOfRecord(userId: string, record: CardPlace & CardPartSnapshot): Promise<CardPlace | 'ended' | 'unknown'> {
    const place = placeOf(record)
    const found = await partOfTimer(userId, place)
    if (found === 'unknown')
      return 'unknown'
    // The end of a part drops its records. A crash between the store of the end and the drop leaves them here.
    if (found === 'ended') {
      await inLedger(userId, ledger => removePart(ledger, place))
      return 'ended'
    }
    if (found !== 'gone')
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
    // The index of the sessions can load again while the conversation loads, and a new part shows only in the chat space
    // of the timer.
    if (!sessionId || sessions.index?.userId !== userId || timersUserId !== userId)
      return 'unknown'
    const fresh = { sessionId, messageId: nanoid(), partId: nanoid(), kind: place.kind }
    await sessions.storeMessage(sessionId, {
      id: fresh.messageId,
      role: 'assistant',
      content: '',
      slices: [{ type: 'part', id: fresh.partId, kind: place.kind, data: record.data, text: record.text ?? '', ...(record.state !== undefined ? { state: record.state } : {}) }],
      tool_results: [],
      createdAt: Date.now(),
    })
    const moved = await inLedger(userId, ledger => movePart(ledger, place, fresh, record.characterId))
    return moved ? fresh : 'unknown'
  }

  /** Brings the questions of a part whose chat was archived or deleted to a new part of the card. */
  function moveQuestionsOf(userId: string, key: string) {
    fires = fires.then(async () => {
      const question = (await ledgerOf(userId).read()).questions?.find(record => cardPlaceKey(record) === key)
      if (question)
        await placeOfRecord(userId, question)
    }).catch(error => console.warn('[cards] A question did not move:', error))
  }

  /**
   * Fires a timer. Its fire is work in the ledger while its event runs, so a stop of its chain drops what the event
   * sets, and the event can set the next time under the same name. A card sets the next time of a timer that comes
   * again, so the card decides which days count.
   *
   * A timer that the card did not set again leaves after its event. It stays, stalled, when its time was missed or its
   * event failed, so the owner sees it in the list of timers. A missed time is not made up: its event carries `missed`
   * and no calls of the press before it, and the card decides what the miss means. A script fails the same way on the
   * same input, so a failed event runs again only after a change of the code of its recipe, as a missed time.
   */
  async function fireTimer(userId: string, key: string, missed: boolean, turn: number | undefined) {
    if (turn !== epoch || timersUserId !== userId)
      return
    const entry = (await ledgerOf(userId).read()).entries.find(record => cardTimerKey(record) === key)
    // A timer that moved to a new part, stopped, stalled, or was set to a later time while this fire waited has
    // nothing to fire under this key now.
    if (!entry || !armable(entry) || entry.at > Date.now())
      return
    if (!ofRecipeNow(entry)) {
      await inLedger(userId, (ledger) => {
        ledger.entries = ledger.entries.filter(record => cardTimerKey(record) !== key)
      })
      return
    }
    const stall = (reason: CardTimerStall) => inLedger(userId, (ledger) => {
      ledger.entries = ledger.entries.map(record => cardTimerKey(record) === key && record.at === entry.at ? { ...record, stalled: reason } : record)
    })
    // A deleted character has no persona for an ask, and its emotion would show on another character. Its timer stalls
    // and comes back as a missed time with the character. The characters must be read first.
    const characterId = characterOfTimer(entry)
    if (characterId && characters.ready && !characters.cards.has(characterId)) {
      await stall('character')
      return
    }
    // The fire starts as work. A miss is recorded now, and a time on time clears the record of an older miss.
    const fire = nanoid()
    const started = await inLedger(userId, (ledger) => {
      const current = ledger.entries.find(record => cardTimerKey(record) === key && record.at === entry.at)
      if (!current || !armable(current))
        return false
      ledger.entries = ledger.entries.map((record) => {
        if (record !== current)
          return record
        const { missed: _, ...rest } = record
        return missed ? { ...rest, missed: record.at } : rest
      })
      ledger.work = [...(ledger.work ?? []), { id: fire, ...placeOf(current), kind: 'fire', from: sourceOf(entry.name, current), at: current.at, context: contextId }]
      return true
    })
    if (!started?.result)
      return
    // The fire ends in the context that runs the timers then, also after a hand-over while its event ran.
    const store = useCardRuntimeStore(pinia)
    const end = (outcome: CardFireOutcome) => toCards(() => store.endFire(fire, outcome))
    const place = await placeOfRecord(userId, entry)
    if (turn !== epoch) {
      await end('handed')
      return
    }
    // The timer waits for the next start, as the timer of a part that can come back. A part that ended dropped it.
    if (place === 'unknown' || place === 'ended') {
      if (place === 'unknown')
        waitingStart.set(key, entry.at)
      await end('handed')
      return
    }
    let outcome: CardFireOutcome
    try {
      const { event, options } = timerEvent(entry.name, entry, missed, fire)
      const result = await runtimeOf(place).runtime.dispatch(event, 'wake', options)
      // An event that did not run because the timers went to another context runs there again.
      if (result.status === 'problem')
        outcome = turn === epoch ? 'failed' : 'handed'
      else
        outcome = missed ? 'missed' : 'done'
    }
    catch (error) {
      console.warn('[cards] The event of a timer failed:', error)
      outcome = 'failed'
    }
    settle(place)
    await end(outcome)
  }

  /**
   * Ends the fire `fire` of a timer. The card set the timer again when its entry has another time now. Only the entry
   * with the time that fired leaves or stalls, because the card can write a new time under its name while the fire
   * ends. A next time that waits for the owner stands for the timer, so the timer leaves then. A stop of the chain
   * removed the work and the timer, and the end changes nothing then. A fire that went to another context leaves its
   * timer, and the context that runs the timers now fires it again.
   */
  async function endFire(fire: string, outcome: CardFireOutcome) {
    const userId = await timersUser()
    if (!userId)
      return
    await inLedger(userId, (ledger) => {
      const work = (ledger.work ?? []).find(record => record.id === fire)
      ledger.work = (ledger.work ?? []).filter(record => record !== work)
      if (!work?.from || outcome === 'handed')
        return
      const { name, chain } = work.from
      const ofPart = (record: CardPlace) => cardPlaceKey(record) === cardPlaceKey(work)
      const fired = ledger.entries.find(record => ofPart(record) && record.name === name && record.at === work.at && record.stalled === undefined)
      if (!fired)
        return
      const asking = (ledger.questions ?? []).some(question => ofPart(question) && question.use.kind === 'timers' && (question.event === name || (question.from?.name === name && question.from.chain === chain)))
      ledger.entries = outcome === 'done' || asking
        ? ledger.entries.filter(record => record !== fired)
        : ledger.entries.map(record => record === fired ? { ...record, stalled: outcome } : record)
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
  async function nameOldTimer(userId: string, timer: CardTimerEntry) {
    const key = cardTimerKey(timer)
    const found = await partOfTimer(userId, timer)
    if (found === 'unknown')
      return
    const raw = typeof found === 'string' ? undefined : toRaw(found.part)
    const wake = raw?.wake
    await inLedger(userId, (ledger) => {
      ledger.entries = ledger.entries.filter(record => cardTimerKey(record) !== key)
      if (!raw || !wake)
        return
      ledger.entries.push({
        ...timer,
        name: wake.name,
        value: wake.value,
        at: wake.at,
        ...(wake.allows ? { allows: [...wake.allows] } : {}),
        data: raw.data,
        state: raw.state,
        text: raw.text,
        characterId: sessions.sessionMetas[timer.sessionId]?.characterId,
        chain: timer.chain ?? nanoid(),
      })
    })
  }

  /**
   * Ends the questions whose recipe no longer declares their capability with the purpose and the code that they show.
   * Each one comes back to its card as `replaced`.
   */
  async function endStaleQuestions(userId: string) {
    const stale: string[] = []
    for (const question of (await ledgerOf(userId).read()).questions ?? []) {
      const found = cardOfKind(recipes.usable, question.kind)
      // A recipe that is not usable removed its questions already.
      if (found && (purposeOf(found.recipe, question.use.kind) !== question.purpose || await moduleHashOf(found.recipe) !== question.module))
        stale.push(question.id)
    }
    if (!stale.length)
      return
    const ran = await inLedger(userId, ledger => stale.flatMap((id) => {
      const question = takeQuestion(ledger, id)
      return question ? [question] : []
    }))
    for (const question of ran?.result ?? []) {
      const place = placeOf(question)
      await runtimeOf(place).runtime.refuse(question.event, 'replaced', question.from, question.use.kind === 'timers')
      settle(place)
    }
  }

  /**
   * The work of contexts that left the coordination gets no answer. Its calls go back to their cards as `replaced`, so a
   * card does not wait for them, and the fire of a timer that a context left fires again.
   */
  async function dropLeftWork(userId: string) {
    const ran = await inLedger(userId, (ledger) => {
      const left = (ledger.work ?? []).filter(record => record.context !== contextId && !participants.has(record.context))
      ledger.work = (ledger.work ?? []).filter(record => !left.includes(record))
      return left
    })
    // The fire of a timer fires again, and a use that the owner allowed started its call as work of its own.
    for (const work of ran?.result ?? []) {
      if ((work.kind === 'ask' || work.kind === 'fetch') && work.event)
        await runtimeOf(placeOf(work)).runtime.refuse(work.event, 'replaced', work.from)
    }
  }

  /**
   * Starts the timers of the profile when this context starts to run them, also of parts in sessions that no window
   * opened since the start. It takes the next turn in the ledger, so the context that ran them before changes nothing
   * more. A due timer fires at once, and each question shows again.
   */
  async function resumeAll() {
    // The index of the sessions loads while the app starts. The recipes load too, because a timer whose recipe is not
    // read yet finds no card.
    await until(() => sessions.isReady && Boolean(sessions.index)).toBe(true)
    await recipes.ready()
    const userId = sessions.index?.userId
    // Another context can take the timers while this one waits for the reads.
    if (!userId || !owning)
      return
    clock.dispose()
    armed.clear()
    waitingStart.clear()
    const turn = await ledgerOf(userId).transact((ledger) => {
      ledger.epoch = (ledger.epoch ?? 0) + 1
      return ledger.epoch
    })
    if (!owning)
      return
    epoch = turn
    timersUserId = userId
    const ledger = await ledgerOf(userId).read()
    for (const timer of ledger.entries) {
      if (!ofRecipeNow(timer))
        await inLedger(userId, (current) => { current.entries = current.entries.filter(record => cardTimerKey(record) !== cardTimerKey(timer)) })
      else if (timer.name === undefined)
        await nameOldTimer(userId, timer)
    }
    await dropLeftWork(userId)
    await endStaleQuestions(userId)
    // The first change arms the clock and shows the lists, also when nothing changed.
    await inLedger(userId, () => {})
    // A character that came back while no context ran the timers brings its timers back now.
    if (characters.ready)
      recoverTimers(userId, timer => timer.stalled === 'character' && characters.cards.has(characterOfTimer(timer) ?? ''))
  }

  /**
   * Stops a timer that a list shows, or removes a stalled one. A stop outside the card stops the chain of the timer, so
   * the other timers, questions, and work of its chain go in the same change of the ledger. The card gets the event of
   * each timer with `{ stopped: true }`, the named one first. The events bring no calls and set no timer, as a refusal
   * does not. A row of a next time that waits refuses its question, and stops its chain too. `recipeId` limits the stop
   * to the timers of one recipe, for a recipe that runs in its own session. See {@link CardTimerStop} for the result.
   */
  async function stopTimer(key: string, recipeId?: string): Promise<CardTimerStop> {
    const userId = await timersUser()
    if (!userId)
      return { status: 'not-running' }
    const ran = await inLedger(userId, (ledger) => {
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
      return { record: structuredClone(record), name, others, question: Boolean(question) }
    })
    const stopped = ran?.result
    if (!ran)
      return { status: 'not-running' }
    if (!stopped)
      return { status: 'not-found' }
    const { record, name, others } = stopped
    if (name === undefined)
      return { status: 'stopped', card: 'gone', alsoStopped: [] }
    const place = placeOf(record)
    const names = [name, ...others]
    const host = hostOf(place, userId)
    await host.load?.()
    const live = host.read() !== undefined
    const archived = live ? undefined : await archivedPartOf(userId, place)
    const runtime = live ? runtimeOf(place).runtime : new CardPartRuntime(snapshotHost(userId, place, record, archived))
    const results = await Promise.all(names.map(each => runtime.dispatch({ name: each, value: { stopped: true } }, 'answer', { quiet: true, endsTimer: true })))
    if (live)
      settle(place)
    let card: 'notified' | 'gone' | 'failed' = 'gone'
    if (results[0]?.status !== 'done')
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
  function snapshotHost(userId: string, place: CardPlace, record: CardPartSnapshot, archived: ChatSlicesPart | undefined): CardPartHost {
    let view: CardPartView | undefined = archived
      ? { data: archived.data, state: archived.state, text: archived.text }
      : { data: record.data, state: record.state, text: record.text ?? '' }
    return {
      ...hostOf(place, userId),
      load: undefined,
      forget: undefined,
      read: () => view,
      apply: async (change, work) => {
        if (!view)
          return undefined
        const snapshot = snapshotOf(place, view, change)
        const ran = await inLedger(userId, ledger => applyTimers(ledger, place, change, snapshot, work === undefined || workAlive(ledger, work)))
        if (!ran)
          return undefined
        view = change.ended ? undefined : { data: snapshot.data, state: snapshot.state, text: snapshot.text ?? '' }
        if (archived && ('state' in change || change.text !== undefined || change.ended))
          await sessions.storePartState(place.sessionId, place.messageId, place.partId, snapshot.state, snapshot.text ?? '', change.ended)
        return ran.result
      },
    }
  }

  /** The part that `place` names in an archived chat of the profile, while its card did not end it. */
  async function archivedPartOf(userId: string, place: CardPlace) {
    if (sessions.index?.userId !== userId || sessions.sessionMetas[place.sessionId]?.archivedAt === undefined)
      return undefined
    if (!sessions.getSessionMessagesIfLoaded(place.sessionId) && !await sessions.loadSession(place.sessionId))
      return undefined
    return livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId)
  }

  /**
   * The parts that the reply of a turn shows, by the id of the turn, until the reply is stored. The model can send them
   * events in the same turn. Each event waits until the reply is stored, because the runtime reads and writes stored
   * parts. The turn and the store of its reply run in this context, so these functions run here without sync.
   */
  const replies = new Map<string, Array<{ partId: string, kind: string, events: CardEvent[] }>>()

  /** Notes a part that the reply of a turn shows. */
  function showInReply(turnId: string, partId: string, kind: string) {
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
        await useCardRuntimeStore(pinia).dispatch(place, event, 'model', { afterReply: true })
    }
  }

  /** Drops the parts of a turn that ended without a stored reply, with the events that waited for it. */
  function dropReply(turnId: string) {
    replies.delete(turnId)
  }

  /** Listens to the reports of the cards. Returns the function that stops it. */
  function onReport(listener: (report: CardReport) => void) {
    reportListeners.add(listener)
    return () => reportListeners.delete(listener)
  }

  /** Listens to what the cards play on the character. Returns the function that stops it. */
  function onAct(listener: (act: CardAct) => void) {
    actListeners.add(listener)
    return () => actListeners.delete(listener)
  }

  /**
   * Stops the timers in this context when another context runs them. The ledger keeps them, their questions, and the
   * work of the calls on their way for that context. A call on its way finishes, and its answer runs there.
   */
  function releaseTimers() {
    epoch = undefined
    resuming = undefined
    timersUserId = undefined
    clock.dispose()
    armed.clear()
    for (const { runtime } of runtimes.values())
      runtime.release()
    runtimes.clear()
    releaseTimerRole?.()
    releaseTimerRole = undefined
  }

  // Each context creates this store at its start, so a context runs the timers as soon as the coordination gives them to
  // it, also a web tab that shows only Settings. A context without synchronization, for example a unit test, runs none.
  if (synced) {
    onScopeDispose(synced.onCoordinationChange((coordination) => {
      participants = new Set(coordination.participants.map(participant => participant.id))
      cardsRun = coordination.participants.some(participant => participant.roles.includes(syncedRoles.cardTimers))
      if (cardsRun)
        waitingForCards.splice(0).forEach(resolve => resolve())
      const owns = ownsTimers(coordination, synced.participantId)
      if (owns !== owning) {
        owning = owns
        if (owns) {
          releaseTimerRole = synced.addRole(syncedRoles.cardTimers)
          const start = resumeAll().catch(error => console.warn('[cards] The timers did not start:', error)).finally(() => {
            if (resuming === start)
              resuming = undefined
          })
          resuming = start
        }
        else {
          releaseTimers()
        }
        return
      }
      // A context that left takes the answers of its calls with it.
      if (owning && timersUserId)
        void dropLeftWork(timersUserId).catch(error => console.warn('[cards] The work of a context that left did not end:', error))
    }))
  }

  return { held, timers, timersReady, dispatch, decide, stopTimer, applyPart, holdUse, beginWork, endWork, endFire, onReport, onAct, showInReply, partsInReply, dispatchAfterReply, settleReply, dropReply }
}, {
  synced: {
    // The runtimes, their calls, the ledger, and the clock live in the one context that holds `card-timers`, so each
    // part runs once and each timer fires once.
    actions: {
      dispatch: inTimerOwner,
      decide: inTimerOwner,
      stopTimer: inTimerOwner,
      applyPart: inTimerOwner,
      holdUse: inTimerOwner,
      beginWork: inTimerOwner,
      endWork: inTimerOwner,
      endFire: inTimerOwner,
    },
    state: true,
  },
})
