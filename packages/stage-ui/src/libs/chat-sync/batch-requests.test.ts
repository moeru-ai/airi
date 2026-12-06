import type { ChatBatchInput } from './batch-requests'

import { describe, expect, it } from 'vitest'

import { splitBatchRequests } from './batch-requests'

function chatOf(id: string, messageCount: number, content = 'hello'): ChatBatchInput {
  return {
    id,
    title: id,
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-10-01T09:10:00.000Z',
    characterId: 'luna',
    messages: Array.from({ length: messageCount }, (_, index) => ({
      id: `${id}-${index}`,
      role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
      content,
      createdAt: '2026-10-01T09:00:00.000Z',
    })),
  }
}

/** The message ids of each request, by chat. */
function shapeOf(requests: ChatBatchInput[][]) {
  return requests.map(request => request.map(chat => [chat.id, chat.messages.map(message => message.id)]))
}

describe('splitBatchRequests', () => {
  it('keeps a small import in one request, with chats that have no message', () => {
    const { requests, skippedMessageIds } = splitBatchRequests([chatOf('a', 2), chatOf('b', 0)])

    expect(shapeOf(requests)).toEqual([[['a', ['a-0', 'a-1']], ['b', []]]])
    expect(skippedMessageIds).toEqual([])
  })

  it('starts a new request after the limit of chats', () => {
    const { requests } = splitBatchRequests([chatOf('a', 1), chatOf('b', 1), chatOf('c', 1)], { chats: 2, messages: 100, bytes: 100_000 })

    expect(requests.map(request => request.map(chat => chat.id))).toEqual([['a', 'b'], ['c']])
  })

  it('continues a chat in the next request after the limit of messages, with the same chat fields', () => {
    const { requests } = splitBatchRequests([chatOf('a', 5)], { chats: 50, messages: 2, bytes: 100_000 })

    expect(shapeOf(requests)).toEqual([[['a', ['a-0', 'a-1']]], [['a', ['a-2', 'a-3']]], [['a', ['a-4']]]])
    expect(requests[2][0]).toMatchObject({ title: 'a', characterId: 'luna', createdAt: '2026-10-01T09:00:00.000Z' })
  })

  it('keeps each request under the limit of bytes, and counts multi-byte text by its bytes', () => {
    const limits = { chats: 50, messages: 5000, bytes: 2000 }
    const { requests, skippedMessageIds } = splitBatchRequests([chatOf('a', 6, '记'.repeat(100)), chatOf('b', 1)], limits)

    expect(requests.length).toBeGreaterThan(1)
    for (const request of requests)
      expect(new TextEncoder().encode(JSON.stringify({ chats: request })).length).toBeLessThanOrEqual(limits.bytes + 20)
    expect(requests.flat().flatMap(chat => chat.messages.map(message => message.id))).toEqual(['a-0', 'a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'b-0'])
    expect(skippedMessageIds).toEqual([])
  })

  it('leaves out a message that is larger than one request, and reports its id', () => {
    const chat = chatOf('a', 3)
    chat.messages[1] = { ...chat.messages[1], content: 'x'.repeat(5000) }
    const { requests, skippedMessageIds } = splitBatchRequests([chat], { chats: 50, messages: 5000, bytes: 2000 })

    expect(requests.flat().flatMap(item => item.messages.map(message => message.id))).toEqual(['a-0', 'a-2'])
    expect(skippedMessageIds).toEqual(['a-1'])
  })
})
