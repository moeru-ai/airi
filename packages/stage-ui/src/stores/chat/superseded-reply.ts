import type { ChatHistoryItem } from '../../types/chat'

/**
 * Whether the owner wrote after a reply. Such a reply is old, so its questions and cards send nothing more. A reply that
 * streams now is not in the history yet, so it is never old.
 */
export function isReplySuperseded(messages: readonly ChatHistoryItem[], replyId: string) {
  const index = messages.findIndex(message => message.id === replyId)
  return index >= 0 && messages.slice(index + 1).some(message => message.role === 'user')
}
