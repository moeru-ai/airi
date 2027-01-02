import type { ChatHistoryItem } from '@proj-airi/core-agent'
import type { MemoryRecallContext } from '@proj-airi/stage-shared/memory-formation'

import { memoryRecallProtocol, recallContextLimit, recallContextTextLimit } from '@proj-airi/stage-shared/memory-formation'

const historyReadLimit = 24

function observation(message: ChatHistoryItem, limit: number) {
  if (message.role !== 'user' || message.notice || message.sentByCard || typeof message.content !== 'string'
    || !message.id || !/^[\w-]{1,96}$/u.test(message.id)
    || message.createdAt === undefined || !Number.isSafeInteger(message.createdAt) || message.createdAt < 0
    || message.content.length > limit || !message.content.trim()) {
    return
  }
  return { id: message.id, text: message.content, observedAt: message.createdAt }
}

/** Reads a bounded suffix of the committed session at the correlated user turn. */
export function assembleRecallContext(
  history: readonly ChatHistoryItem[],
  turn: string,
  mode: MemoryRecallContext['mode'],
): MemoryRecallContext | undefined {
  const available = history.slice(-historyReadLimit)
  const index = available.findLastIndex(message => message.id === turn)
  const message = available[index]
  const current = message && observation(message, 4096)
  if (!message || !current)
    return

  const prior = available.slice(0, index).flatMap((message) => {
    const item = observation(message, recallContextTextLimit)
    return item && item.observedAt <= current.observedAt ? [item] : []
  })
  const recent = prior.slice(-recallContextLimit)
  const reply = message.replyToMessageId && prior.find(item => item.id === message.replyToMessageId)
  if (reply && !recent.includes(reply))
    recent.splice(0, 1, reply)
  return { version: memoryRecallProtocol, mode, current, recent }
}
