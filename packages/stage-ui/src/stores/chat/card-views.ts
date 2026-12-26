import type { CardHome } from '../../libs/bubble-cards/card-windows'
import type { CardView, CardViewValue } from '../../libs/cards/view-state'

import { defineEventa, defineInvoke, defineInvokeEventa, defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/broadcast-channel'
import { getBootProfileId } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { onScopeDispose, shallowReactive, toRaw, watch } from 'vue'

import { cardPlaceKey } from '../../libs/bubble-cards/card-ledger'
import { useChatSessionStore } from './session-store'
import { useChatStreamStore } from './stream-store'

interface StoredView {
  home: CardHome
  /** The values that the owner changed, by the place of the part in the card. */
  values: Map<string, CardViewValue>
}

interface CardViewChange {
  home: CardHome
  place: string
  value: CardViewValue
}

const cardViewChanged = defineEventa<CardViewChange>('eventa:card-views:changed')
/** The replies of these cards are gone. Only the keeper sends it. */
const cardViewsRemoved = defineEventa<CardHome[]>('eventa:card-views:removed')
/** Gives a window that opens the views of all cards. Only the keeper answers. */
const cardViewsRead = defineInvokeEventa<StoredView[]>('eventa:card-views:read')

/**
 * The view of each card in the chat. A card has one view in all windows, so a second chat and the window of the card
 * show it as the owner left it.
 *
 * Every window holds the views in memory, and each change of one value goes to all of them. One window is the keeper
 * (see `keep`). The views never reach the disk. They go when the app quits, or when its windows load another profile.
 *
 * The store is not synced, because the owner types into a view. Each commit of a synced store sends the state of all
 * synced stores, with the messages of the chats.
 */
export const useCardViewsStore = defineStore('chat-card-views', () => {
  const sessions = useChatSessionStore()
  const stream = useChatStreamStore()
  const views = shallowReactive(new Map<string, StoredView>())
  // Two profiles that read the same backup have the same ids of cards, so each profile has a channel of its own.
  const { context, dispose } = createContext(new BroadcastChannel(`airi:card-views:${getBootProfileId()}`), { closeOnDispose: true })
  onScopeDispose(dispose)

  function change({ home, place, value }: CardViewChange) {
    const key = cardPlaceKey(home)
    const view = views.get(key) ?? { home, values: shallowReactive(new Map()) }
    view.values.set(place, value)
    views.set(key, view)
  }

  // An event of this window reaches its own listeners too, before `emit` returns.
  context.on(cardViewChanged, ({ body }) => body && change(body))
  context.on(cardViewsRemoved, ({ body }) => body?.forEach(home => views.delete(cardPlaceKey(home))))

  defineInvoke(context, cardViewsRead)().then((stored) => {
    for (const { home, values } of stored) {
      // A value that this window has came after its question, so it is as new as the answer, or newer.
      const known = views.get(cardPlaceKey(home))?.values
      values.forEach((value, place) => known?.has(place) || change({ home, place, value }))
    }
  }, () => {
    // The window closed before the answer.
  })

  /** Whether the chat still has the reply of the card. Only the window that runs the chats knows it. */
  function replyExists({ sessionId, messageId }: CardHome) {
    const messages = toRaw(sessions.sessionMessages[sessionId])
    // The history of a session loads when a window shows it. Until then, it says nothing about the reply.
    if (!messages)
      return !sessions.isReady || sessions.sessionMetas[sessionId] !== undefined
    return messages.some(message => message.id === messageId)
      // A retry can still restore a reply that it cut.
      || sessions.sessionMetas[sessionId]?.provisionalDeletedMessageIds?.includes(messageId)
      // The chat stores a reply before its turn ends.
      || stream.activeTurns.some(turn => turn.message.id === messageId)
  }

  /**
   * Makes this window the keeper of the views, until the scope of the caller ends. The keeper gives the views to each
   * window that opens, and removes each view whose reply is gone. No other window does either, so an old copy never
   * comes back.
   *
   * Only the main window calls it. That window lives as long as the app, and it runs every deletion.
   */
  function keep() {
    onScopeDispose(defineInvokeHandler(context, cardViewsRead, () => [...views.values()].map(({ home, values }) => ({ home, values: new Map(values) }))))

    // The view goes with its reply, so an import of a backup does not bring back words that the owner deleted. A window
    // that has not heard of the deletion can still send a change, and the view of that change goes too.
    watch(() => [...views.values()].map(view => view.home).filter(home => !replyExists(home)), (gone) => {
      if (gone.length > 0)
        void context.emit(cardViewsRemoved, gone)
    })
  }

  /** The view of the card at `home`. It is reactive, also before the first change. */
  function viewOf(home: CardHome): CardView {
    const key = cardPlaceKey(home)
    return {
      get: place => views.get(key)?.values.get(place),
      set: (place, value) => void context.emit(cardViewChanged, { home, place, value }),
    }
  }

  return { keep, viewOf }
})
