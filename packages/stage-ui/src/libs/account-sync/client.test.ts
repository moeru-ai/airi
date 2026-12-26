import { expect, it, vi } from 'vitest'

import { createAccountSyncClient } from './client'

it('advertises permanent erasure support on memory feed requests', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
    cursor: 1,
    hasMore: false,
    changes: { chats: [], messages: [], memoryErasuresChanged: true },
  }))
  const client = createAccountSyncClient({ serverUrl: 'https://example.com', fetch })
  const response = await client.readChanges(0, ['character-memory'])
  expect(response.cursor).toBe(1)
  expect(response.changes.memoryErasuresChanged).toBe(true)
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('X-AIRI-Memory-Protocol')).toBe('3')
})

it('omits the memory protocol when the feed excludes memories', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
    cursor: 1,
    hasMore: false,
    changes: {},
  }))
  const client = createAccountSyncClient({ serverUrl: 'https://example.com', fetch })
  await client.readChanges(0, ['character-card'])
  expect(new Headers(fetch.mock.calls[0][1]?.headers).has('X-AIRI-Memory-Protocol')).toBe(false)
})

it('cancels a pending page when the memory switch changes', async () => {
  const controller = new AbortController()
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    controller.abort()
    init?.signal?.throwIfAborted()
    return Response.json({ cursor: 1, hasMore: false, changes: {} })
  })
  const client = createAccountSyncClient({ serverUrl: 'https://example.com', fetch })
  await expect(client.readChanges(0, ['character-memory'], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
