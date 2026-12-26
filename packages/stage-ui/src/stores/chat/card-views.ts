import type { CardHome } from '../../libs/bubble-cards/card-windows'
import type { CardView, CardViewValue } from '../../libs/cards/view-state'

import { useCrossWindowChannel } from '@proj-airi/stage-shared/composables'
import { getBootProfileId } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { hasInjectionContext, inject, shallowReactive, toRaw, watch } from 'vue'

import { cardPlaceKey } from '../../libs/bubble-cards/card-ledger'
import { injectKeyPiniaSynced } from '../../libs/pinia/synced-context'
import { useChatSessionStore } from './session-store'

interface StoredView {
  home: CardHome
  /** The values that the owner changed, by the place of the part in the card. */
  values: Map<string, CardViewValue>
}

/** What the windows send each other. A window that opens sends `asked`, and the others answer with `all`. */
type CardViewMessage
  = | { type: 'changed', home: CardHome, place: string, value: CardViewValue }
    | { type: 'removed', homes: CardHome[] }
    | { type: 'asked' }
    | { type: 'all', views: StoredView[] }

/**
 * The view of each card in the chat. A card has one view in all windows, so a second chat and the window of the card
 * show it as the owner left it.
 *
 * Every window holds the views in memory, and sends each change of one value to the others. A window that opens gets the
 * views from them. The views never reach the disk, and they go when the app quits or changes to another profile.
 *
 * The store is not synced, because the owner types into a view. Each commit of a synced store sends the state of all
 * synced stores, with the messages of the chats.
 */
export const useCardViewsStore = defineStore('chat-card-views', () => {
  const sessions = useChatSessionStore()
  const synced = hasInjectionContext() ? inject(injectKeyPiniaSynced, undefined) : undefined
  const views = shallowReactive(new Map<string, StoredView>())
  // Two profiles that read the same backup have the same ids of cards, so each profile has a channel of its own.
  const { data: received, post } = useCrossWindowChannel<CardViewMessage>(`airi:card-views:${getBootProfileId()}`)

  function change(home: CardHome, place: string, value: CardViewValue) {
    const key = cardPlaceKey(home)
    const view = views.get(key) ?? { home, values: shallowReactive(new Map()) }
    view.values.set(place, value)
    views.set(key, view)
  }

  function remove(homes: CardHome[]) {
    homes.forEach(home => views.delete(cardPlaceKey(home)))
  }

  watch(received, (message) => {
    if (message?.type === 'changed') {
      change(message.home, message.place, message.value)
    }
    else if (message?.type === 'removed') {
      remove(message.homes)
    }
    else if (message?.type === 'asked' && views.size > 0) {
      post({ type: 'all', views: [...views.values()].map(({ home, values }) => ({ home, values: new Map(values) })) })
    }
    else if (message?.type === 'all') {
      for (const { home, values } of message.views) {
        // A value that this window has is as new as the answer, or newer.
        const known = views.get(cardPlaceKey(home))?.values
        values.forEach((value, place) => known?.has(place) || change(home, place, value))
      }
    }
  }, { flush: 'sync' })
  post({ type: 'asked' })

  /** The cards whose reply is in the history. A reply that streams is not in it yet, so its card is not gone. */
  function storedHomes() {
    return [...views.values()].map(view => view.home).filter(({ sessionId, messageId }) =>
      toRaw(sessions.sessionMessages[sessionId])?.some(message => message.id === messageId))
  }

  // The view goes with its reply, so an import of a backup does not bring back words that the owner deleted. The leader
  // runs each deletion, so it sees all of them. The history of another window is empty while the leader loads again.
  watch(storedHomes, (now, before) => {
    if (!synced?.isLeader())
      return
    const gone = before.filter(home => !now.includes(home) && views.has(cardPlaceKey(home)))
    if (gone.length === 0)
      return
    remove(gone)
    post({ type: 'removed', homes: gone })
  })

  /** The view of the card at `home`. It is reactive, also before the first change. */
  function viewOf(home: CardHome): CardView {
    const key = cardPlaceKey(home)
    return {
      get: place => views.get(key)?.values.get(place),
      set: (place, value) => {
        change(home, place, value)
        post({ type: 'changed', home, place, value })
      },
    }
  }

  return { viewOf }
})
