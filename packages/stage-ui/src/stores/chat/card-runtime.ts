import type { CardWakeEntry } from '../../database/repos/card-wakes.repo'
import type { CardDispatchResult, CardHeldKind, CardPartHost } from '../../libs/bubble-cards/part-runtime'
import type { CardEvent } from '../../libs/bubble-cards/script'
import type { ChatPartWake } from '../../types/chat'
import type { Recipe } from '../recipes'

import { until } from '@vueuse/core'
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

import { cardWakesRepo } from '../../database/repos/card-wakes.repo'
import { fetchForCard } from '../../libs/bubble-cards/card-fetch'
import { CardPartRuntime, livePartOf } from '../../libs/bubble-cards/part-runtime'
import { keepRecipeScripts, recipeScriptOf } from '../../libs/bubble-cards/recipe-scripts'
import { syncedRoles } from '../../libs/pinia/synced-context'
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
  /** The name of the recipe of the card. */
  recipe: string
  text: string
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
  const { ask } = useCardAsk()

  /** The capability that each part waits for, by the key of its place. Only the context of the runtimes writes it. */
  const held = ref<Record<string, CardHeldKind>>({})

  const runtimes = new Map<string, { runtime: CardPartRuntime, host: CardPartHost }>()
  const reportListeners = new Set<(report: CardReport) => void>()

  // A recipe that leaves the usable recipes frees its module. Its parts find no card and take no events until it is back.
  watch(() => recipes.usable.map(recipe => recipe.id), ids => keepRecipeScripts(new Set(ids)))

  /**
   * The parts that wait for a wake, by the key of their place. It loads once, and each change saves it in order, so the
   * saves of two parts never cross. Only the context of the runtimes writes it.
   */
  let wakeIndex: Promise<Map<string, CardWakeEntry>> | undefined
  let wakeSaves: Promise<void> = Promise.resolve()
  function loadWakeIndex() {
    wakeIndex ??= cardWakesRepo.list().then(entries => new Map(entries.map(entry => [cardPlaceKey(entry), entry])))
    return wakeIndex
  }
  async function noteWake(place: CardPlace, wake: ChatPartWake | null) {
    const index = await loadWakeIndex()
    const key = cardPlaceKey(place)
    if (wake)
      index.set(key, { sessionId: place.sessionId, messageId: place.messageId, partId: place.partId, kind: place.kind, at: wake.at })
    else if (index.has(key))
      index.delete(key)
    else
      return
    wakeSaves = wakeSaves.then(() => cardWakesRepo.save([...index.values()])).catch((error) => {
      console.warn('[cards] The wakes of the cards did not save:', error)
    })
    await wakeSaves
  }

  function hostOf(place: CardPlace): CardPartHost {
    const key = cardPlaceKey(place)
    const owner = () => cardOfKind(recipes.usable, place.kind)
    const stored = () => {
      if (sessions.sessionMetas[place.sessionId]?.archivedAt !== undefined)
        return undefined
      return livePartOf(sessions.getSessionMessagesIfLoaded(place.sessionId) ?? [], place.messageId, place.partId)
    }
    return {
      // A wake can fire in a session that no window opened since the start, so the runtime loads it first.
      load: async () => {
        if (!sessions.getSessionMessagesIfLoaded(place.sessionId) && sessions.sessionMetas[place.sessionId])
          await sessions.loadSession(place.sessionId)
      },
      script: async () => {
        const found = owner()
        return found && { script: await recipeScriptOf(found.recipe), card: found.card }
      },
      read: stored,
      forget: () => {
        runtimes.delete(key)
        void noteWake(place, null)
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
        if (change.wake !== undefined)
          await noteWake(place, change.wake)
      },
      capability: (kind) => {
        const permission = owner()?.recipe.permissions?.find(entry => entry.kind === kind)
        if (!permission)
          return 'missing'
        return permission.allowed ? 'allowed' : 'ask'
      },
      hold: (kind) => {
        const { [key]: _old, ...rest } = held.value
        held.value = kind ? { ...rest, [key]: kind } : rest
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
          reportListeners.forEach(listener => listener({ sessionId: place.sessionId, recipe: found.recipe.name, text }))
      },
    }
  }

  /** The runtime of a part. A part that takes no more events loses its runtime. */
  function runtimeOf(place: CardPlace) {
    const key = cardPlaceKey(place)
    let entry = runtimes.get(key)
    if (!entry) {
      const host = hostOf(place)
      entry = { runtime: new CardPartRuntime(host), host }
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
   * Runs an event of the hand of the owner. The result carries the effects that need the hand in the view: a message of
   * the owner, a file to open, and a file to save. A drag passes the state that it draws now as `base`.
   */
  async function dispatch(place: CardPlace, event: CardEvent, base?: { state: unknown, text: string }): Promise<CardDispatchResult> {
    const result = await runtimeOf(place).runtime.dispatch(event, 'hand', { base })
    settle(place)
    return result
  }

  /** Runs an event of the model in a turn. Only its update and its end apply. */
  async function dispatchFromModel(place: CardPlace, event: CardEvent): Promise<CardDispatchResult> {
    const result = await runtimeOf(place).runtime.dispatch(event, 'model')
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
    if (runtimes.has(cardPlaceKey(place)) || hostOf(place).read()?.wake)
      await runtimeOf(place).runtime.resume()
  }

  /**
   * Arms the wakes of every part that waits for one, also in sessions that no window opened since the start. The
   * context that takes the speech player calls it, as the runtimes live there. A part that is gone leaves the index.
   */
  async function resumeAll() {
    // The session index loads while the app starts. Before it, no part is found, and its wake would leave the index.
    await until(() => sessions.isReady).toBe(true)
    const index = await loadWakeIndex()
    for (const entry of index.values()) {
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
        await noteWake(place, null)
    }
  }

  /** Listens to the reports of the cards. Returns the function that stops it. */
  function onReport(listener: (report: CardReport) => void) {
    reportListeners.add(listener)
    return () => reportListeners.delete(listener)
  }

  return { held, dispatch, dispatchFromModel, decide, resume, resumeAll, onReport }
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
