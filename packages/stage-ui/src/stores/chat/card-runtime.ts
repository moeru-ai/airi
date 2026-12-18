import type { SyncedPiniaCoordination } from 'pinia-plugin-synced'

import type { Emotion } from '../../constants/emotions'
import type { CardTimerEntry, CardTimerStall } from '../../database/repos/card-wakes.repo'
import type { CardChainStop, CardDispatchOptions, CardDispatchResult, CardEventOrigin, CardHeldUse, CardPartChange, CardPartHost, CardPartView, CardTimer } from '../../libs/bubble-cards/part-runtime'
import type { CardEvent } from '../../libs/bubble-cards/script'
import type { ChatSlicesPart } from '../../types/chat'
import type { Recipe } from '../recipes'

import { until } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia } from 'pinia'
import { hasInjectionContext, inject, onScopeDispose, ref, toRaw, watch } from 'vue'

import { CardTimerIndex, cardTimerKey } from '../../database/repos/card-wakes.repo'
import { recipeIdOfCardKind } from '../../libs/bubble-cards'
import { fetchForCard } from '../../libs/bubble-cards/card-fetch'
import { storedFor } from '../../libs/bubble-cards/card-storage'
import { CardTimerClock } from '../../libs/bubble-cards/card-timers'
import { CardPartRuntime, chainOfStop, fromTimerOf, livePartOf, timerEvent } from '../../libs/bubble-cards/part-runtime'
import { keepRecipeScripts, recipeScriptOf } from '../../libs/bubble-cards/recipe-scripts'
import { sha256Hex } from '../../libs/file-transfer/transfer'
import { injectKeyPiniaSynced, syncedRoles } from '../../libs/pinia/synced-context'
import { useAiriCardStore } from '../modules/airi-card'
import { useRecipeStorageStore } from '../recipe-storage'
import { useRecipesStore } from '../recipes'
import { useCardAsk } from './card-ask'
import { useChatSessionStore } from './session-store'

/** Where a part of a recipe card sits in the chat. */
export interface CardPlace {
  sessionId: string
  messageId: string
  partId: string
  /** The kind of the part, which names its recipe and its card. */
  kind: string
}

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
   * The event of the timer ran, and its next time `asking` waits for the owner to allow it. The timer fires no more,
   * so the lists show the next time that waits instead of its time.
   */
  asking?: { name: string, at: number, every?: string }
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

/** A timer whose name the index knows. Only these arm. */
type NamedTimer = CardTimerEntry & { name: string }

/** What a card plays on the character of its session: an emotion, and the line of an answer to the card. */
export interface CardAct {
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

/** The key of a part in the runtimes and in `held`. */
export function cardPlaceKey(place: Pick<CardPlace, 'sessionId' | 'messageId' | 'partId'>) {
  return `${place.sessionId}/${place.messageId}/${place.partId}`
}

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

/**
 * The routed actions run only in the context that holds `card-timers`. Without a holder they fail, because another
 * context would arm a timer that it never fires. The runtimes hand on their own writes after a holder comes.
 */
/** The purpose that a recipe gives a capability now, as the question of the capability shows it. */
function purposeOf(recipe: Recipe, kind: string) {
  return recipe.permissions?.find(entry => entry.kind === kind)?.purpose ?? ''
}

/** The SHA-256 of the module of a recipe, so a question kept across a restart knows the code that asked it. */
function moduleHashOf(recipe: Recipe) {
  return sha256Hex(new Blob([recipe.module ?? '']))
}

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
 * card scripts and holds their asks and fetches, also while no window shows the part. A view only draws a part and
 * sends the events of the hand here.
 *
 * It also owns the timers of the cards. A timer lives in the index of the device, not in its part, so a restart, an
 * archived chat, or a deleted chat does not stop it. When its part is gone, a new part of the card shows in the
 * conversation that the character uses now. Only the script of the card, the owner, or a recipe that turns off or goes
 * stops a timer.
 *
 * The runtimes and the timers live in the one context that holds `card-timers`, so each part runs once and each timer
 * fires once, also when two windows show the part. The parts that wait for the owner and the timers
 * are shared state, so every window shows them.
 */
export const useCardRuntimeStore = defineStore('chat-card-runtime', () => {
  const sessions = useChatSessionStore()
  const characters = useAiriCardStore()
  const recipes = useRecipesStore()
  const storage = useRecipeStorageStore()
  const { ask } = useCardAsk()
  // The host of a part calls the routed actions of this store, so the writes of timers reach the context of the timers.
  const pinia = getActivePinia()

  /** The capability that each part waits for, by the key of its place. Only the context of the runtimes writes it. */
  const held = ref<Record<string, CardHeldUse>>({})
  /** The timers of the profile, for the lists of timers. Only the context of the runtimes writes it. */
  const timers = ref<CardTimerView[]>([])
  /** Whether a context published the timers since the start, so a list tells "no timers" from "not read yet". */
  const timersReady = ref(false)
  /**
   * The chains that a stop ended since the app started, in every context. An answer of such a chain that comes later,
   * also in a context that took the cards over, sets no timer. An answer does not live past a restart, so neither does
   * this list.
   */
  const stoppedChains = ref<string[]>([])

  function markStopped(chain: string) {
    if (!stoppedChains.value.includes(chain))
      stoppedChains.value = [...stoppedChains.value, chain]
  }

  /** The runtime of each part, with the kind of its card. */
  const runtimes = new Map<string, { runtime: CardPartRuntime, host: CardPartHost, kind: string }>()
  const reportListeners = new Set<(report: CardReport) => void>()
  const actListeners = new Set<(act: CardAct) => void>()

  /** The index of the timers of each chat space. A profile has one. */
  const timerIndexes = new Map<string, CardTimerIndex>()
  function timersOf(userId: string) {
    let index = timerIndexes.get(userId)
    if (!index) {
      index = new CardTimerIndex(userId)
      timerIndexes.set(userId, index)
    }
    return index
  }
  /** The timers of `timersUserId` that wait. Only the context that runs the timers has a chat space here. */
  const clock = new CardTimerClock()
  let timersUserId: string | undefined
  /** Whether the coordination gives the timers to this context now. See `ownsTimers`. */
  let owning = false
  /** Counts each time that this context starts or stops running the timers. A fire runs only in the turn that queued it. */
  let ownerTurn = 0
  /** Gives up the role `card-timers`, which this context holds while it runs the timers. */
  let releaseTimerRole: (() => void) | undefined
  /** Whether a context held `card-timers` in the coordination that this context read last. */
  let cardsRun = false
  /** The events that released runtimes hand on, until a context holds `card-timers`. */
  const waitingForCards: Array<() => void> = []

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

  // A recipe that the owner turns off or deletes frees its module and loses its timers. Its parts take no events until
  // it is back. The list is empty before the first read, so only a recipe that was in it can leave.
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
    if (!timersUserId)
      return
    if (left.size)
      void dropTimers(timersUserId, timer => left.has(recipeIdOfCardKind(timer.kind)))
    // A change of the code brings back the timers whose event failed, because the new code can run it.
    if (changed.size)
      recoverTimers(timersUserId, timer => timer.stalled === 'failed' && changed.has(recipeIdOfCardKind(timer.kind)))
  })

  // A question that a timer keeps shows on its part. When the chat of the part is archived or deleted, the question comes
  // back at once on a new part of the card, as a fire of another timer of the part would bring it.
  watch(() => timers.value.filter((timer) => {
    const meta = sessions.sessionMetas[timer.sessionId]
    return timer.asking && (meta ? meta.archivedAt !== undefined : sessions.isReady)
  }).map(timer => timer.key).join('\n'), (keys) => {
    const userId = timersUserId
    if (!userId || !keys)
      return
    for (const key of keys.split('\n')) {
      void timersOf(userId).get(key).then((entry) => {
        if (entry?.asking && entry.name !== undefined)
          restoreAsking(userId, { ...entry, name: entry.name })
      })
    }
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

  /**
   * The host of a part in the chat space `userId`. Before the index of the sessions loads, the part reads as gone, and
   * its runtime stops without a change to its timers.
   */
  function hostOf(place: CardPlace, userId: string | undefined): CardPartHost {
    const key = cardPlaceKey(place)
    const account = () => (userId !== undefined && sessions.index?.userId === userId ? userId : undefined)
    // The owner reads the usable recipes at each call, so an edit of the recipe reaches a part that lives on.
    const owner = () => cardOfKind(recipes.usable, place.kind)
    const stored = () => {
      if (!account() || sessions.sessionMetas[place.sessionId]?.archivedAt !== undefined)
        return undefined
      return livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId)
    }
    // The turn of the recipe when the runtime started. An answer that a released runtime hands on runs only in that
    // turn, as an answer that the release met: a recipe that turned off and on since frees its old calls.
    const recipeTurn = owner()?.recipe.enabledId ?? null
    return {
      // A wake can fire in a session that no window opened since the start, so the runtime loads it first.
      load: async () => {
        if (account() && !sessions.getSessionMessagesIfLoaded(place.sessionId) && sessions.sessionMetas[place.sessionId])
          await sessions.loadSession(place.sessionId)
      },
      script: async () => {
        const found = owner()
        return found && { script: await recipeScriptOf(found.recipe), card: found.card }
      },
      read: stored,
      // A part that is gone keeps its timers: the next one shows a new part of the card.
      forget: () => {
        runtimes.delete(key)
      },
      forward: (event, origin, options) => toCards(() => useCardRuntimeStore(pinia).dispatch(place, event, origin, options, recipeTurn)),
      write: async (change) => {
        const part = stored()
        if (!part)
          return
        const state = 'state' in change ? change.state : part.state
        const text = change.text ?? part.text
        // A change of timers only leaves the part as it is, so the session is not written again.
        if ('state' in change || change.text !== undefined || change.ended)
          await sessions.storePartState(place.sessionId, place.messageId, place.partId, state, text, change.ended)
        if (account())
          return await toCards(() => useCardRuntimeStore(pinia).keepPartTimers(place, { data: toRaw(part.data), state: toRaw(state), text }, change))
      },
      keepAsking: (fired, next) => {
        const current = timersUserId
        if (current)
          void keepQuestion(current, place, fired, next).catch(error => console.warn('[cards] A question of a timer did not keep:', error))
      },
      chainStopped: chain => stoppedChains.value.includes(chain),
      stopChain: markStopped,
      closeKept: (fired) => {
        const key = cardTimerKey({ ...place, name: fired.name })
        if (timersUserId)
          void dropTimers(timersUserId, entry => cardTimerKey(entry) === key && entry.asking !== undefined && entry.chain === fired.chain).catch(error => console.warn('[cards] A kept timer did not leave:', error))
      },
      capability: (kind) => {
        const permission = owner()?.recipe.permissions?.find(entry => entry.kind === kind)
        if (!permission)
          return 'missing'
        return permission.allowed ? 'allowed' : 'ask'
      },
      purpose: kind => owner()?.recipe.permissions?.find(entry => entry.kind === kind)?.purpose ?? '',
      // The storage belongs to the recipe and the chat space, so every part of the recipe in every session reads one value.
      stored: async (script) => {
        const found = owner()
        const current = account()
        return found && current ? storedFor(script, await storage.load(found.recipe.id, current)) : null
      },
      store: async (script, value) => {
        const found = owner()
        const current = account()
        const declared = script.storage()
        if (found && current && declared)
          await storage.write(found.recipe.id, current, value, declared.version)
      },
      hold: (use) => {
        const { [key]: _old, ...rest } = held.value
        held.value = use ? { ...rest, [key]: use } : rest
      },
      allowAlways: async (kind) => {
        const found = owner()
        if (found)
          await recipes.setPermissionAllowed(found.recipe.id, kind, true)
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
   * An answer comes here from a runtime that went to another context, with the options of its call and `recipeTurn`, the
   * turn of the recipe when that runtime started. A recipe that turned off and on since drops the answer.
   */
  async function dispatch(place: CardPlace, event: CardEvent, origin: Exclude<CardEventOrigin, 'wake'>, options: CardDispatchOptions = {}, recipeTurn?: string | null): Promise<CardDispatchResult> {
    if (recipeTurn !== undefined && (cardOfKind(recipes.usable, place.kind)?.recipe.enabledId ?? null) !== recipeTurn)
      return { status: 'problem', problem: 'The recipe of the card turned off and on after the call.' }
    const result = await runtimeOf(place).runtime.dispatch(event, origin, options)
    settle(place)
    return result
  }

  /** The answer of the owner to the question `id` of a use that the part holds. */
  async function decide(place: CardPlace, choice: 'once' | 'always' | 'deny', id: string) {
    await runtimes.get(cardPlaceKey(place))?.runtime.decide(choice, id)
  }

  /** Shows the timers of the profile in every window. */
  async function publishTimers(userId: string) {
    const entries = await timersOf(userId).list()
    if (timersUserId !== userId)
      return
    timers.value = entries.flatMap(timer => timer.name !== undefined
      ? [{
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
          ...(timer.asking ? { asking: { name: timer.asking.name, at: timer.asking.timer.at, ...(timer.asking.timer.every ? { every: timer.asking.timer.every } : {}) } } : {}),
        }]
      : [])
    timersReady.value = true
  }

  /**
   * The fires of timers run one at a time, so two timers of a part that is gone move it to one new part. Each fire reads
   * its timer from the index when it runs, because the part writes its state there after the timer was armed.
   */
  let fires: Promise<void> = Promise.resolve()

  function armTimer(userId: string, timer: NamedTimer) {
    const key = cardTimerKey(timer)
    const turn = ownerTurn
    clock.arm(key, timer.at, (missed) => {
      fires = fires.then(() => fireTimer(userId, key, missed, turn)).catch(error => console.warn('[cards] A timer did not fire:', error))
    })
  }

  /**
   * Whether the recipe of a timer runs it: the recipe is usable, and the card set the timer since the recipe last turned
   * on. A recipe that the owner turned off and on does not bring back its old timers. The turns are ids, not times, so a change of the clock of the device does not mix them up.
   */
  function ofRecipeNow(timer: CardTimerEntry) {
    const found = cardOfKind(recipes.usable, timer.kind)
    return Boolean(found) && (found?.recipe.enabledId === undefined || timer.enabledId === found.recipe.enabledId)
  }

  /** Whether a timer has a time to fire. A stalled timer, and a timer that keeps a question, wait for the owner instead. */
  function armable(timer: CardTimerEntry): timer is NamedTimer {
    return timer.name !== undefined && timer.stalled === undefined && timer.asking === undefined
  }

  /**
   * Fires again the stalled timers that `test` picks, because the cause of the stall is gone. Each fires once as a
   * missed time, so its card sets the next time and calls nothing. A cause that holds again stalls it again.
   */
  function recoverTimers(userId: string, test: (timer: CardTimerEntry) => boolean) {
    const turn = ownerTurn
    // One timer at a time: a fire can move the timers of its part, so the next one is read from the index again, by
    // what a move keeps. The chain tells apart two parts with the same name and time. A timer is tried once.
    const identity = (timer: CardTimerEntry) => JSON.stringify([timer.kind, timer.name, timer.at, timer.chain ?? cardPlaceKey(timer)])
    fires = fires.then(async () => {
      const tried = new Set<string>()
      for (;;) {
        const next = (await timersOf(userId).list()).find(entry => entry.stalled !== undefined && !tried.has(identity(entry)) && test(entry))
        if (!next || turn !== ownerTurn)
          return
        tried.add(identity(next))
        const { stalled: _, ...rest } = next
        await timersOf(userId).set(rest)
        await publishTimers(userId)
        await fireTimer(userId, cardTimerKey(next), true, turn)
      }
    }).catch(error => console.warn('[cards] A timer did not fire:', error))
  }

  /**
   * Asks the owner again for the next time that a fired timer kept, on the part of the timer. The event of the timer ran
   * before, so only its question comes back. A part that is gone shows a new part of the card first, as a fire does.
   */
  function restoreAsking(userId: string, timer: NamedTimer) {
    const turn = ownerTurn
    fires = fires.then(async () => {
      if (timersUserId !== userId || turn !== ownerTurn)
        return
      // A question that came back already, through another move or start, is not under the old place now.
      if (!(await timersOf(userId).get(cardTimerKey(timer)))?.asking)
        return
      const place = await placeOfTimer(userId, timer)
      if (place === 'unknown' || place === 'ended' || timersUserId !== userId || turn !== ownerTurn)
        return
      // A move takes the entry to the new part, so the question is read again at the place of now.
      const entry = await timersOf(userId).get(cardTimerKey({ ...place, name: timer.name }))
      const asking = entry?.asking
      if (!entry || !asking)
        return
      const kept = (other: CardTimerEntry) => cardTimerKey(other) === cardTimerKey(entry) && other.asking !== undefined
      if (entry.chain && stoppedChains.value.includes(entry.chain)) {
        await dropTimers(userId, kept)
        return
      }
      const runtime = runtimeOf(place).runtime
      const fromTimer = fromTimerOf(timer.name, entry)
      // An answer runs only with the code and the purpose that its question showed, as an answer on the card does. A
      // recipe that changed either since ends the question as replaced.
      const found = cardOfKind(recipes.usable, place.kind)
      if (!found || purposeOf(found.recipe, 'timers') !== asking.purpose || await moduleHashOf(found.recipe) !== asking.module) {
        await dropTimers(userId, kept)
        await runtime.dispatch({ name: asking.name, value: { refused: true, reason: 'replaced' } }, 'answer', { quiet: true, endsTimer: true, fromTimer })
        settle(place)
        return
      }
      await runtime.restoreNext(fromTimer, { name: asking.name, timer: asking.timer })
    }).catch(error => console.warn('[cards] The question of a timer did not come back:', error))
  }

  /**
   * Keeps in the index a question about the next time `next` that follows from the fired timer `fired`, with the purpose
   * and the code that it shows. The fired timer keeps it while its event ends. A question that an answer asks gets an
   * entry of its own under the name of the fired timer, unless a timer of that name runs, which keeps its own time.
   */
  async function keepQuestion(userId: string, place: CardPlace, fired: NonNullable<CardDispatchOptions['fromTimer']>, next: { name: string, timer: CardTimer }) {
    const found = cardOfKind(recipes.usable, place.kind)
    if (!found || (fired.chain && stoppedChains.value.includes(fired.chain)))
      return
    const index = timersOf(userId)
    const key = cardTimerKey({ ...place, name: fired.name })
    const asking = { ...next, purpose: purposeOf(found.recipe, 'timers'), module: await moduleHashOf(found.recipe) }
    const entry = await index.get(key)
    if (entry?.asking)
      return
    if (entry) {
      // The fired timer, while its event ends. A timer that runs under the name, or one of another chain, stays as it is.
      if (entry.chain !== fired.chain || entry.at > Date.now() || entry.stalled !== undefined)
        return
      await index.set({ ...entry, asking })
    }
    else {
      const part = livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId)
      if (!part)
        return
      await index.set({
        ...place,
        name: fired.name,
        at: next.timer.at,
        ...(fired.chain ? { chain: fired.chain } : {}),
        ...(fired.repeats ? { repeats: true as const } : {}),
        ...(fired.purpose !== undefined ? { purpose: fired.purpose } : {}),
        data: toRaw(part.data),
        state: toRaw(part.state),
        text: part.text,
        enabledId: found.recipe.enabledId,
        characterId: sessions.sessionMetas[place.sessionId]?.characterId,
        asking,
      })
    }
    await publishTimers(userId)
  }

  /**
   * Keeps the timers that an event of a part set or stopped. The host of a part calls it through the store, so it runs
   * in the context that runs the timers, and that context saves the one index. Without such a context, the index keeps
   * them for the next one.
   */
  async function keepPartTimers(place: CardPlace, part: CardPartView, change: CardPartChange): Promise<CardChainStop | undefined> {
    const userId = timersUserId ?? sessions.index?.userId
    return userId ? await keepTimers(userId, place, part, change) : undefined
  }

  /** Removes the timers that `test` picks, and stops them. */
  async function dropTimers(userId: string, test: (timer: CardTimerEntry) => boolean) {
    for (const timer of await timersOf(userId).remove(test))
      clock.disarm(cardTimerKey(timer))
    await publishTimers(userId)
  }

  /**
   * Keeps the timers that an event of a part set or stopped, and the part as its timers know it: the data, the state,
   * and the text after each write. A new part of the card goes on from them when this part is gone. A part that ended
   * keeps no timers.
   */
  async function keepTimers(userId: string, place: CardPlace, part: CardPartView, change: CardPartChange): Promise<CardChainStop | undefined> {
    const ofPart = cardPlaceKey(place)
    const index = timersOf(userId)
    if (change.ended) {
      await dropTimers(userId, timer => cardPlaceKey(timer) === ofPart)
      return undefined
    }
    const last = { data: toRaw(part.data), state: toRaw(part.state), text: part.text }
    const chainStop: CardChainStop = { chains: [], stopped: [] }
    for (const [name, timer] of Object.entries(change.timers ?? {})) {
      const key = cardTimerKey({ ...place, name })
      if (!timer) {
        const [removed] = await index.remove(entry => cardTimerKey(entry) === key)
        clock.disarm(key)
        // A stop of the card from outside the chain of the timer stops that chain (see `chainOfStop`). Its other timers go
        // in the index too, so the chain stays stopped after a restart.
        const chain = change.stop ? chainOfStop(removed, change.stop) : undefined
        if (chain) {
          markStopped(chain)
          const others = await index.remove(entry => cardPlaceKey(entry) === ofPart && entry.chain === chain)
          for (const entry of others)
            clock.disarm(cardTimerKey(entry))
          chainStop.chains.push(chain)
          chainStop.stopped.push(...others.flatMap(entry => entry.name !== undefined ? [entry.name] : []))
        }
        continue
      }
      // A stopped chain sets no timer, also from an event that passed the check of its runtime before the stop.
      if (timer.chain && stoppedChains.value.includes(timer.chain))
        continue
      // A timer that the card sets again keeps the record of a miss, until a time comes on time.
      const { missed } = await index.get(key) ?? {}
      const entry: NamedTimer = { ...place, name, ...timer, ...last, enabledId: cardOfKind(recipes.usable, place.kind)?.recipe.enabledId, characterId: sessions.sessionMetas[place.sessionId]?.characterId, ...(missed !== undefined ? { missed } : {}) }
      await index.set(entry)
      armTimer(userId, entry)
    }
    // The other timers of the part follow its last state too. A timer that this change set has it already.
    const set = new Set(Object.keys(change.timers ?? {}).map(name => cardTimerKey({ ...place, name })))
    const followed = await index.update(entry => cardPlaceKey(entry) === ofPart && !set.has(cardTimerKey(entry)), entry => ({ ...entry, ...last }))
    if (change.timers || followed.length)
      await publishTimers(userId)
    return chainStop.chains.length ? chainStop : undefined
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
   * The place of the part that a timer notifies now. When the part is gone, a new part of the card shows in the
   * conversation that the character uses now, with the data, the state, and the text that the old part had last. Every
   * timer of the old part moves to it. The timer that fires moves without arming, because its caller runs its event.
   * `unknown` keeps every timer as it is for the next start, and the owner can remove one in the list.
   */
  async function placeOfTimer(userId: string, timer: NamedTimer): Promise<CardPlace | 'ended' | 'unknown'> {
    const place = { sessionId: timer.sessionId, messageId: timer.messageId, partId: timer.partId, kind: timer.kind }
    const found = await partOfTimer(userId, place)
    if (found === 'unknown')
      return 'unknown'
    // The end of a part drops its timers. A crash between the store of the end and the drop leaves them here.
    if (found === 'ended') {
      await dropTimers(userId, entry => cardPlaceKey(entry) === cardPlaceKey(place))
      return 'ended'
    }
    if (found !== 'gone')
      return place
    settle(place)
    let sessionId: string | undefined
    try {
      if (timer.characterId)
        sessionId = await sessions.ensureCharacterSession(timer.characterId)
    }
    catch (error) {
      console.warn('[cards] A timer found no conversation for a new card:', error)
    }
    // The index of the sessions can load again while the conversation loads, and a new part shows only in the chat space
    // of the timer.
    if (!sessionId || sessions.index?.userId !== userId || timersUserId !== userId)
      return 'unknown'
    const fresh = { sessionId, messageId: nanoid(), partId: nanoid(), kind: timer.kind }
    await sessions.storeMessage(sessionId, {
      id: fresh.messageId,
      role: 'assistant',
      content: '',
      slices: [{ type: 'part', id: fresh.partId, kind: timer.kind, data: timer.data, text: timer.text ?? '', ...(timer.state !== undefined ? { state: timer.state } : {}) }],
      tool_results: [],
      createdAt: Date.now(),
    })
    const ofPart = cardPlaceKey(place)
    for (const entry of await timersOf(userId).list()) {
      if (cardPlaceKey(entry) === ofPart)
        clock.disarm(cardTimerKey(entry))
    }
    const moved = await timersOf(userId).update(entry => cardPlaceKey(entry) === ofPart, entry => ({ ...entry, sessionId: fresh.sessionId, messageId: fresh.messageId, partId: fresh.partId, characterId: timer.characterId }))
    for (const next of moved) {
      // A question that a timer of the part kept comes back on the new part, as it does at a start.
      if (next.asking && next.name !== undefined && next.name !== timer.name)
        restoreAsking(userId, { ...next, name: next.name })
      else if (armable(next) && next.name !== timer.name)
        armTimer(userId, next)
    }
    return fresh
  }

  /**
   * Fires a timer. The timer stays while its event runs, and the event can set the next time under the same name. A
   * card sets the next time of a timer that comes again, so the card decides which days count.
   *
   * A timer that the card did not set again leaves after its event. It stays, stalled, when its time was missed or its
   * event failed, so the owner sees it in the list of timers. A missed time is not made up: its event carries `missed`
   * and no calls of the press before it, and the card decides what the miss means. A script fails the same way on the
   * same input, so a failed event runs again only after a change of the code of its recipe, as a missed time.
   */
  async function fireTimer(userId: string, key: string, missed: boolean, turn: number) {
    // A context that gave the timers to another one, also for a moment, fires nothing that it queued before.
    const mine = () => timersUserId === userId && turn === ownerTurn
    if (!mine())
      return
    const index = timersOf(userId)
    const timer = (await index.list()).find(entry => cardTimerKey(entry) === key)
    // A timer that moved to a new part, stopped, stalled, or was set to a later time while this fire waited has
    // nothing to fire under this key now.
    if (!timer || !armable(timer) || timer.at > Date.now())
      return
    if (!ofRecipeNow(timer)) {
      await dropTimers(userId, entry => cardTimerKey(entry) === key)
      return
    }
    // A deleted character has no persona for an ask, and its emotion would show on another character. Its timer stalls
    // and comes back as a missed time with the character. The characters must be read first.
    const characterId = characterOfTimer(timer)
    if (characterId && characters.ready && !characters.cards.has(characterId)) {
      await index.set({ ...timer, stalled: 'character' })
      await publishTimers(userId)
      return
    }
    // A miss is recorded now, and a time on time clears the record of an older miss.
    const { missed: older, ...rest } = timer
    const firing: NamedTimer = missed ? { ...rest, missed: timer.at } : rest
    if (missed || older !== undefined)
      await index.set(firing)
    const place = await placeOfTimer(userId, firing)
    await publishTimers(userId)
    // The timer waits for the next start, as the timer of a part that can come back. A part that ended dropped it.
    if (place === 'unknown' || place === 'ended' || !mine())
      return
    // The owner can stop the timer while its session loads. Then its event does not run.
    const placed = cardTimerKey({ ...place, name: timer.name })
    if (!(await index.list()).some(entry => cardTimerKey(entry) === placed) || !mine())
      return
    let failed: boolean
    try {
      const { event, options } = timerEvent(timer.name, timer, missed)
      const result = await runtimeOf(place).runtime.dispatch(event, 'wake', options)
      failed = result.status === 'problem'
    }
    catch (error) {
      console.warn('[cards] The event of a timer failed:', error)
      failed = true
    }
    // The context that runs the timers now fires the timer again, and keeps its entry.
    if (!mine())
      return
    // The card set the timer again when its entry has another time now. Only the entry with the time that fired leaves or
    // stalls, because the card can write a new time under its key while this fire ends.
    const fired = (entry: CardTimerEntry) => cardTimerKey(entry) === placed && entry.at === timer.at && entry.asking === undefined
    const left = (await index.list()).find(fired)
    // A next time that waits for the owner keeps the entry with its question, through `keepAsking`, so a restart asks
    // again without the event. The entry leaves when the question leaves, through `closeKept`.
    const asking = runtimes.get(cardPlaceKey(place))?.runtime.askingFor(timer.name, timer.chain)
    settle(place)
    if (!left || asking)
      return
    if (missed || failed)
      await index.update(fired, entry => ({ ...entry, stalled: failed ? 'failed' : 'missed' }))
    else
      await index.remove(fired)
    await publishTimers(userId)
  }

  // NOTICE:
  // The release before named timers kept one nameless timer per part, and the part kept it in `wake`.
  // The start names such entries once.
  // Source: `CardWakeIndex` and `ChatPartWake` before this change.
  // Removal condition: one release after named timers ship. Then make `CardTimerEntry.name` required.
  /**
   * Gives a name to a timer that a part keeps in its `wake`. It returns undefined while the part is `unknown`, so the
   * timer waits for the next start. A part that is surely gone drops it.
   */
  async function namedTimerOf(userId: string, timer: CardTimerEntry): Promise<NamedTimer | undefined> {
    const index = timersOf(userId)
    const key = cardTimerKey(timer)
    const found = await partOfTimer(userId, timer)
    if (found === 'unknown')
      return undefined
    const raw = typeof found === 'string' ? undefined : toRaw(found.part)
    const wake = raw?.wake
    if (!raw || !wake) {
      await index.remove(entry => cardTimerKey(entry) === key)
      return undefined
    }
    const named: NamedTimer = {
      ...timer,
      name: wake.name,
      value: wake.value,
      at: wake.at,
      ...(wake.allows ? { allows: [...wake.allows] } : {}),
      data: raw.data,
      state: raw.state,
      text: raw.text,
      characterId: sessions.sessionMetas[timer.sessionId]?.characterId,
      // A stop names the chain, so an old timer gets one as a timer that a card sets now does.
      chain: timer.chain ?? nanoid(),
    }
    await index.remove(entry => cardTimerKey(entry) === key)
    await index.set(named)
    return named
  }

  /**
   * Arms the timers of the profile when this context starts to run them, also of parts in sessions that no window
   * opened since the start. A due timer fires at once.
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
    ownerTurn++
    // Another context can have changed the index while this one did not run the timers, so it reads the index again.
    timerIndexes.clear()
    timersUserId = userId
    for (const timer of await timersOf(userId).list()) {
      if (timersUserId !== userId)
        return
      if (!ofRecipeNow(timer)) {
        await dropTimers(userId, entry => cardTimerKey(entry) === cardTimerKey(timer))
        continue
      }
      const named = timer.name === undefined ? await namedTimerOf(userId, timer) : timer
      if (named?.asking && named.name !== undefined)
        restoreAsking(userId, { ...named, name: named.name })
      else if (named && armable(named))
        armTimer(userId, named)
    }
    await publishTimers(userId)
    // A character that came back while no context ran the timers brings its timers back now.
    if (characters.ready)
      recoverTimers(userId, timer => timer.stalled === 'character' && characters.cards.has(characterOfTimer(timer) ?? ''))
  }

  /**
   * Stops a timer that a list shows, or removes a stalled one. A stop outside the card stops the chain of the timer, so
   * the other timers of its chain go in the same change of the index. The card gets the event of each with
   * `{ stopped: true }`, the named one first. The events bring no calls and set no timer, as a refusal does not.
   * `recipeId` limits the stop to the timers of one recipe, for a recipe that runs in its own session. See
   * {@link CardTimerStop} for what it returns.
   */
  async function stopTimer(key: string, recipeId?: string): Promise<CardTimerStop> {
    const userId = timersUserId
    if (!userId)
      return { status: 'not-running' }
    const index = timersOf(userId)
    const timer = await index.get(key)
    if (!timer || (recipeId !== undefined && recipeIdOfCardKind(timer.kind) !== recipeId))
      return { status: 'not-found' }
    // The chain stops first, so an event of it that writes now sets nothing after the stop.
    if (timer.chain)
      markStopped(timer.chain)
    const ofPart = cardPlaceKey(timer)
    const removed = await index.remove(entry => cardTimerKey(entry) === key || (timer.chain !== undefined && cardPlaceKey(entry) === ofPart && entry.chain === timer.chain))
    for (const entry of removed)
      clock.disarm(cardTimerKey(entry))
    await publishTimers(userId)
    if (timer.name === undefined)
      return { status: 'stopped', card: 'gone', alsoStopped: [] }
    const place = { sessionId: timer.sessionId, messageId: timer.messageId, partId: timer.partId, kind: timer.kind }
    // An answer of its events can still be on its way, so the runtime drops what the chain sets after now.
    if (timer.chain)
      runtimes.get(cardPlaceKey(place))?.runtime.stop(timer.chain)
    const names = [timer.name, ...removed.flatMap(entry => entry.name !== undefined && entry.name !== timer.name ? [entry.name] : [])]
    const host = hostOf(place, userId)
    await host.load?.()
    const live = host.read() !== undefined
    const archived = live ? undefined : await archivedPartOf(userId, place)
    const runtime = live ? runtimeOf(place).runtime : new CardPartRuntime(snapshotHost(userId, place, timer, archived))
    const results = await Promise.all(names.map(name => runtime.dispatch({ name, value: { stopped: true } }, 'answer', { quiet: true, endsTimer: true })))
    if (live)
      settle(place)
    let card: 'notified' | 'gone' | 'failed' = 'gone'
    if (results[0]?.status !== 'done')
      card = 'failed'
    else if (live || archived !== undefined)
      card = 'notified'
    return { status: 'stopped', card, alsoStopped: names.slice(1) }
  }

  /**
   * The host of a part that takes no events because its chat is archived or deleted, for the stop of its timers. It
   * reads the part in the archived chat, or else the part as the timer keeps it. The part in an archived chat and the
   * other timers of the part keep what the events write, so the card shows the stop when its chat comes back or a new
   * part of the card shows. Every effect applies as on a live part. The events of a stop make no calls.
   */
  function snapshotHost(userId: string, place: CardPlace, timer: CardTimerEntry, archived: ChatSlicesPart | undefined): CardPartHost {
    let view: CardPartView | undefined = archived
      ? { data: archived.data, state: archived.state, text: archived.text }
      : { data: timer.data, state: timer.state, text: timer.text ?? '' }
    return {
      ...hostOf(place, userId),
      load: undefined,
      forget: undefined,
      read: () => view,
      write: async (change) => {
        if (!view)
          return
        view = { ...view, ...('state' in change ? { state: change.state } : {}), ...(change.text !== undefined ? { text: change.text } : {}) }
        if (archived && ('state' in change || change.text !== undefined || change.ended))
          await sessions.storePartState(place.sessionId, place.messageId, place.partId, view.state, view.text, change.ended)
        const chainStop = await keepTimers(userId, place, view, change)
        if (change.ended)
          view = undefined
        return chainStop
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

  /** Stops the timers in this context when another context runs them. The index keeps them for that context. */
  function releaseTimers() {
    ownerTurn++
    clock.dispose()
    timersUserId = undefined
    // The events of the cards go to the next context too. A question that waits here gets no answer, so its card hears
    // that it went elsewhere. A call on its way finishes, and its answer runs there.
    for (const { runtime } of runtimes.values())
      runtime.release()
    runtimes.clear()
    releaseTimerRole?.()
    releaseTimerRole = undefined
  }

  // Each context creates this store at its start, so a context runs the timers as soon as the coordination gives them to
  // it, also a web tab that shows only Settings. A context without synchronization, for example a unit test, runs none.
  const synced = hasInjectionContext() ? inject(injectKeyPiniaSynced, undefined) : undefined
  if (synced) {
    onScopeDispose(synced.onCoordinationChange((coordination) => {
      cardsRun = coordination.participants.some(participant => participant.roles.includes(syncedRoles.cardTimers))
      if (cardsRun)
        waitingForCards.splice(0).forEach(resolve => resolve())
      const owns = ownsTimers(coordination, synced.participantId)
      if (owns === owning)
        return
      owning = owns
      if (owns) {
        releaseTimerRole = synced.addRole(syncedRoles.cardTimers)
        void resumeAll().catch(error => console.warn('[cards] The timers did not start:', error))
      }
      else {
        releaseTimers()
      }
    }))
  }

  return { held, timers, timersReady, stoppedChains, dispatch, decide, stopTimer, keepPartTimers, onReport, onAct, showInReply, partsInReply, dispatchAfterReply, settleReply, dropReply }
}, {
  synced: {
    // The runtimes, their calls, and the timers live in the one context that holds `card-timers`, so each part runs once.
    actions: {
      dispatch: inTimerOwner,
      decide: inTimerOwner,
      stopTimer: inTimerOwner,
      keepPartTimers: inTimerOwner,
    },
    state: true,
  },
})
