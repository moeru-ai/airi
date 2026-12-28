import type { ChatSessionRecord } from '../../types/chat-session'

import { persistedTurnSchema } from '@proj-airi/stage-shared/memory-formation'
import { safeParse } from 'valibot'

/** Projects only the two messages that were part of the successful repository write. */
export function persistedTurnOf(record: Pick<ChatSessionRecord, 'messages'> | undefined, userId: string, assistantId: string) {
  if (!record)
    return
  const index = record.messages.findIndex(message => message.id === userId)
  const user = record.messages[index]
  const assistant = record.messages[index + 1]
  if (assistant?.id !== assistantId)
    return
  if (user?.role !== 'user' || user.notice || user.sentByCard || typeof user.content !== 'string' || !user.content.trim()
    || assistant?.role !== 'assistant' || assistant.interrupted || assistant.proactive || !assistant.completedAt) {
    return
  }

  const turn = safeParse(persistedTurnSchema, {
    userMessage: { id: user.id, text: user.content, at: user.createdAt },
    assistantMessage: { id: assistant.id, at: assistant.completedAt },
  })
  if (turn.success)
    return turn.output
}
