import type { SyncChangesEvent } from '@proj-airi/server-sdk-shared'

import type { ChatWsRuntime } from './runtime'

import { describe, expect, it, vi } from 'vitest'

import { createChatConnectionRegistry } from './connection-registry'
import { boundSyncChangesEvent, publishChatSyncOutcome } from './sync-push'

function runtimeWith(registry = createChatConnectionRegistry()): ChatWsRuntime & { published: unknown[][] } {
  const published: unknown[][] = []
  return {
    registry,
    published,
    broadcast: {
      ensureSubscribed: vi.fn(),
      maybeUnsubscribe: vi.fn(),
      publish: (userId, payload) => published.push(['new-messages', userId, payload]),
      publishSyncChanges: (userId, event) => published.push(['sync', userId, event]),
    },
  }
}

const event: Required<SyncChangesEvent> = { fromCursor: 1, cursor: 2, changes: { chats: [], messages: [] } }

describe('sync push', () => {
  it('sends sync:changes only to connections that asked for it, and chat:new-messages only to the others', () => {
    const registry = createChatConnectionRegistry()
    const feedClient = { newMessages: vi.fn(), syncChanges: vi.fn() }
    const olderClient = { newMessages: vi.fn(), syncChanges: vi.fn() }
    registry.add('owner', 'feed', feedClient)
    registry.add('owner', 'older', olderClient)
    registry.subscribeSync('owner', 'feed')
    const runtime = runtimeWith(registry)
    const payload = { chatId: 'c1', messages: [], fromSeq: 1, toSeq: 1 }

    publishChatSyncOutcome(runtime, { pushes: [{ userId: 'owner', event }], newMessages: [{ userIds: ['owner'], payload }] })

    expect(feedClient.syncChanges).toHaveBeenCalledExactlyOnceWith(event)
    expect(feedClient.newMessages).not.toHaveBeenCalled()
    expect(olderClient.newMessages).toHaveBeenCalledExactlyOnceWith(payload)
    expect(olderClient.syncChanges).not.toHaveBeenCalled()
    // The other instances get both, for their own connections.
    expect(runtime.published).toEqual([['sync', 'owner', event], ['new-messages', 'owner', payload]])
  })

  it('sends only the cursors of a push that is marked as too long to send', () => {
    const registry = createChatConnectionRegistry()
    const client = { newMessages: vi.fn(), syncChanges: vi.fn() }
    registry.add('guest', 'feed', client)
    registry.subscribeSync('guest', 'feed')

    publishChatSyncOutcome(runtimeWith(registry), { pushes: [{ userId: 'guest', event, withoutContent: true }], newMessages: [] })

    expect(client.syncChanges).toHaveBeenCalledExactlyOnceWith({ fromCursor: 1, cursor: 2 })
  })

  it('leaves the content out of an event over the limit and keeps its cursors', () => {
    const large: Required<SyncChangesEvent> = {
      fromCursor: 5,
      cursor: 9,
      changes: {
        chats: [],
        messages: [{ id: 'm1', chatId: 'c1', senderId: 'owner', role: 'user', content: 'x'.repeat(70 * 1024), attachments: [], replyToMessageId: null, extra: null, seq: 1, createdAt: 0, updatedAt: 0, deletedAt: null }],
      },
    }

    expect(boundSyncChangesEvent(large)).toEqual({ fromCursor: 5, cursor: 9 })
    expect(boundSyncChangesEvent(event)).toBe(event)
  })
})
