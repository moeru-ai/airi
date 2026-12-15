import type { InjectionKey, MaybeRefOrGetter } from 'vue'

import type { ChatSendPayload } from '../../../../stores/chat'
import type { ChatHistoryItem } from '../../../../types/chat'

import { nanoid } from 'nanoid'
import { storeToRefs } from 'pinia'
import { computed, inject, shallowReactive, toValue, watch } from 'vue'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'

/**
 * How a chat view sends a message of the owner. The view that shows the chat provides the function that its composer
 * uses, so a message from a reply gets the same tools and the same error handling as a typed one.
 */
export type ChatOwnerSend = (payload: Pick<ChatSendPayload, 'sessionId' | 'text' | 'sentByCard'> & { messageId: string }) => Promise<unknown>

// NOTICE:
// The key comes from the global symbol registry, so every copy of this module gives the same key.
// In development, Vite loads a module again with a `?t=` query when a module that it imports changes. The view that
// provides the send keeps the old copy, so a plain `Symbol()` of the new copy never matches, and every reply locks.
// Source: the import of `use-reply-actions.ts?t=…` next to the provider of the first copy, in the dev desktop app.
// Removal condition: when Vite keeps one instance of a module across hot updates of its dependencies.
export const chatOwnerSendKey: InjectionKey<ChatOwnerSend> = Symbol.for('airi:chat-owner-send')

/**
 * The replies that have a message of the owner on its way, by id. A reply can hold several cards and questions, and
 * all of them wait for that message, so one reply sends one message at a time.
 */
const sendingReplies = shallowReactive(new Set<string>())

/** The messages of a session that is not loaded. One frozen array, so a computed that reads it does not change. */
const noMessages: readonly ChatHistoryItem[] = Object.freeze([])

/**
 * What a reply lets the owner do from inside it: answer its questions, or take a next step of its card. An action sends
 * the next message of the owner in the chat that shows the reply.
 *
 * The actions lock while one of them sends, once the owner has written after the reply, and while the chat cannot take a
 * message, for example when it is archived. So an old reply never sends into the conversation of today. A view without
 * a composer provides no send, so its replies lock too.
 *
 * @param messageId The reply. A reply that streams now is not in the history yet, so its actions stay open.
 * @param sessionId The session of the reply.
 * @default sessionId the session that the chat shows
 */
export function useReplyActions(messageId: MaybeRefOrGetter<string | undefined>, sessionId?: MaybeRefOrGetter<string | undefined>) {
  const ownerSend = inject(chatOwnerSendKey, undefined)
  const { activeChatArchived } = storeToRefs(useChatStore())
  const sessions = useChatSessionStore()
  const { activeSessionId, messages } = storeToRefs(sessions)

  const replySessionId = computed(() => toValue(sessionId) ?? activeSessionId.value)
  const replyMessages = computed(() => replySessionId.value === activeSessionId.value ? messages.value : sessions.getSessionMessagesIfLoaded(replySessionId.value) ?? noMessages)

  /** Whether the owner wrote after the reply. */
  const superseded = computed(() => {
    const id = toValue(messageId)
    const index = id ? replyMessages.value.findIndex(message => message.id === id) : -1
    return index >= 0 && replyMessages.value.slice(index + 1).some(message => message.role === 'user')
  })
  const locked = computed(() => {
    const id = toValue(messageId)
    return !ownerSend || activeChatArchived.value || superseded.value || (id !== undefined && sendingReplies.has(id))
  })

  /**
   * Sends a message of the owner. Resolves the session of the message once the chat stores it, while the reply to it
   * still streams, or undefined when the chat did not take it. The send of the view reports a failed reply in the chat.
   */
  async function send(text: string) {
    const sessionId = replySessionId.value
    if (locked.value || !ownerSend || !text.trim())
      return undefined
    const replyId = toValue(messageId)
    const id = nanoid()
    const stored = () => sessions.getSessionMessages(sessionId).some(message => message.id === id)
    // The send of the view resolves when the whole reply ends, so the message counts as sent once the chat stores it.
    // The send reports its own failure, so this one only ends the wait.
    const turn = ownerSend({ sessionId, text: text.trim(), messageId: id }).then(() => {}, () => {})
    let stopWatch = () => {}
    if (replyId !== undefined)
      sendingReplies.add(replyId)
    try {
      await new Promise<void>((resolve) => {
        stopWatch = watch(stored, isStored => isStored && resolve())
        void turn.then(resolve)
      })
    }
    finally {
      stopWatch()
      if (replyId !== undefined)
        sendingReplies.delete(replyId)
    }
    return stored() ? sessionId : undefined
  }

  return { locked, send }
}
