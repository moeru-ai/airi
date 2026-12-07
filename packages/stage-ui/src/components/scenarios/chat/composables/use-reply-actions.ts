import type { MaybeRefOrGetter } from 'vue'

import { errorMessageFrom } from '@moeru/std'
import { nanoid } from 'nanoid'
import { storeToRefs } from 'pinia'
import { computed, toValue } from 'vue'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'

/**
 * What a reply lets the owner do from inside it: answer its questions, or take a next step of its card. An action sends
 * the next message of the owner in the chat that shows the reply.
 *
 * The actions lock once the owner has written after the reply, and while the chat cannot take a message, for example
 * when it is archived. So an old reply never sends into the conversation of today.
 *
 * @param messageId The reply. A reply that streams now is not in the history yet, so its actions stay open.
 */
export function useReplyActions(messageId: MaybeRefOrGetter<string | undefined>) {
  const chat = useChatStore()
  const { activeChatArchived } = storeToRefs(chat)
  const { activeSessionId, messages } = storeToRefs(useChatSessionStore())

  /** Whether the owner wrote after the reply. */
  const superseded = computed(() => {
    const id = toValue(messageId)
    const index = id ? messages.value.findIndex(message => message.id === id) : -1
    return index >= 0 && messages.value.slice(index + 1).some(message => message.role === 'user')
  })
  const locked = computed(() => activeChatArchived.value || superseded.value)

  /**
   * Sends a message of the owner. Resolves the session of the message once the chat stores it, while the reply to it
   * still streams, or undefined when the chat did not take it. The chat reports a failed reply in the chat itself.
   */
  async function send(text: string) {
    const sessionId = activeSessionId.value
    if (locked.value || !text.trim())
      return undefined
    try {
      await chat.submit({ sessionId, text: text.trim(), messageId: nanoid() })
      return sessionId
    }
    catch (error) {
      console.warn('[reply-actions] Failed to send a message of the owner:', errorMessageFrom(error))
      return undefined
    }
  }

  return { locked, send }
}
