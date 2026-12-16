import type { Emotion } from '../../constants/emotions'
import type { CardDispatchResult, CardHeldUse, CardPartHost } from '../../libs/bubble-cards/part-runtime'
import type { CardEvent } from '../../libs/bubble-cards/script'
import type { Recipe } from '../recipes'

import { until } from '@vueuse/core'
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

import { CardWakeIndex } from '../../database/repos/card-wakes.repo'
import { fetchForCard } from '../../libs/bubble-cards/card-fetch'
import { storedFor } from '../../libs/bubble-cards/card-storage'
import { CardPartRuntime, livePartOf } from '../../libs/bubble-cards/part-runtime'
import { keepRecipeScripts, recipeScriptOf } from '../../libs/bubble-cards/recipe-scripts'
import { syncedRoles } from '../../libs/pinia/synced-context'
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

const inSpeechPlayer = { roles: [syncedRoles.speechPlayer] }

/**
 * The runtime of the recipe cards in the chat. It owns every part that takes events: it runs their events through the
 * card scripts, keeps their wakes, and holds their asks and fetches, also while no window shows the part. A view only
 * draws a part and sends the events of the hand here.
 *
 * The runtimes live in the context that runs the chat turns, the speech player, so each part runs once, also when two
 * windows show it. The parts that wait for the owner are shared state, so every window shows their question.
 */
export const useCardRuntimeStore = defineStore('chat-card-runtime', () => {
  const sessions = useChatSessionStore()
  const recipes = useRecipesStore()
  const storage = useRecipeStorageStore()
  const { ask } = useCardAsk()

  /** The capability that each part waits for, by the key of its place. Only the context of the runtimes writes it. */
  const held = ref<Record<string, CardHeldUse>>({})

  /** The runtime of each part, with the account whose sessions held the part when its runtime started. */
  const runtimes = new Map<string, { runtime: CardPartRuntime, host: CardPartHost, userId: string | undefined }>()
  const reportListeners = new Set<(report: CardReport) => void>()
  const actListeners = new Set<(act: CardAct) => void>()

  // A recipe that leaves the usable recipes frees its module. Its parts find no card and take no events until it is back.
  watch(() => recipes.usable.map(recipe => recipe.id), ids => keepRecipeScripts(new Set(ids)))

  /** The index of the wakes of each account. */
  const wakeIndexes = new Map<string, CardWakeIndex>()
  function wakesOf(userId: string) {
    let index = wakeIndexes.get(userId)
    if (!index) {
      index = new CardWakeIndex(userId)
      wakeIndexes.set(userId, index)
    }
    return index
  }

  /**
   * The host of a part of the account `userId`. After the owner switches accounts, the part reads as gone, and its
   * runtime stops without a change to the wakes of its account.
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
      forget: () => {
        runtimes.delete(key)
        const current = account()
        if (current)
          void wakesOf(current).note(place)
      },
      write: async (change) => {
        const part = stored()
        if (!part)
          return
        await sessions.storePartState(
          place.sessionId,
          place.messageId,
          place.partId,
          'state' in change ? change.state : part.state,
          change.text ?? part.text,
          { ended: change.ended, wake: change.wake },
        )
        const current = account()
        if (current && change.wake !== undefined)
          await wakesOf(current).note(place, change.wake?.at)
      },
      capability: (kind) => {
        const permission = owner()?.recipe.permissions?.find(entry => entry.kind === kind)
        if (!permission)
          return 'missing'
        return permission.allowed ? 'allowed' : 'ask'
      },
      purpose: kind => owner()?.recipe.permissions?.find(entry => entry.kind === kind)?.purpose ?? '',
      // The storage belongs to the recipe and the account, so every part of the recipe in every session reads one value.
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
      // The stage holds the voice and the model of the character, so it plays an act as it plays a reply.
      act: act => actListeners.forEach(listener => listener({ sessionId: place.sessionId, ...act })),
    }
  }

  /** The runtime of a part. A part that takes no more events loses its runtime. */
  function runtimeOf(place: CardPlace) {
    const key = cardPlaceKey(place)
    let entry = runtimes.get(key)
    if (!entry) {
      const userId = sessions.index?.userId
      const host = hostOf(place, userId)
      entry = { runtime: new CardPartRuntime(host), host, userId }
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
   * event of the model, in a turn, applies only its update, its end, and its wake.
   */
  async function dispatch(place: CardPlace, event: CardEvent, origin: 'hand' | 'model', base?: { state: unknown, text: string }): Promise<CardDispatchResult> {
    const result = await runtimeOf(place).runtime.dispatch(event, origin, { base })
    settle(place)
    return result
  }

  /** The answer of the owner to a use that the part holds. */
  async function decide(place: CardPlace, choice: 'once' | 'always' | 'deny') {
    await runtimes.get(cardPlaceKey(place))?.runtime.decide(choice)
  }

  /** Arms the wake that a part stores, for example when it shows. A due wake fires now. */
  async function resume(place: CardPlace) {
    // A part without a wake needs no runtime until an event comes.
    if (runtimes.has(cardPlaceKey(place)) || hostOf(place, sessions.index?.userId).read()?.wake)
      await runtimeOf(place).runtime.resume()
  }

  /**
   * Arms the wakes of every part of the current account that waits for one, also in sessions that no window opened since
   * the start. The context that takes the speech player calls it at the start and after the owner switches accounts, as
   * the runtimes live there. A part that is gone leaves the index.
   */
  async function resumeAll() {
    // The session index of the account loads while the app starts and after a switch of accounts. Before it, no part is
    // found, and its wake would leave the index.
    await until(() => sessions.isReady && Boolean(sessions.index)).toBe(true)
    const userId = sessions.index?.userId
    if (!userId)
      return
    // The runtimes of another account stop. Their wakes stay in the index of their account for its next start.
    for (const [key, entry] of runtimes) {
      if (entry.userId === userId)
        continue
      entry.runtime.dispose()
      runtimes.delete(key)
    }
    for (const entry of await wakesOf(userId).list()) {
      // A switch of accounts during the loop leaves the rest for the resume of that account.
      if (sessions.index?.userId !== userId)
        return
      const place = { sessionId: entry.sessionId, messageId: entry.messageId, partId: entry.partId, kind: entry.kind }
      const { runtime, host } = runtimeOf(place)
      await runtime.resume()
      if (host.read()?.wake)
        continue
      // A wake leaves the index only when its part is surely gone: its session was deleted, or its session loaded
      // without the part. A session that did not load keeps its wakes for the next start.
      const gone = !sessions.sessionMetas[place.sessionId] || sessions.getSessionMessagesIfLoaded(place.sessionId) !== undefined
      settle(place)
      if (gone)
        await wakesOf(userId).note(place)
    }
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
      for (const event of part.events)
        await dispatch({ sessionId, messageId: message.id, partId: part.partId, kind: part.kind }, event, 'model')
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

  return { held, dispatch, decide, resume, resumeAll, onReport, onAct, showInReply, partsInReply, dispatchAfterReply, settleReply, dropReply }
}, {
  synced: {
    // The runtimes, their timers, and their calls live in the context of the chat turns, so each part runs once.
    actions: {
      dispatch: inSpeechPlayer,
      decide: inSpeechPlayer,
      resume: inSpeechPlayer,
      resumeAll: inSpeechPlayer,
    },
    state: true,
  },
})
