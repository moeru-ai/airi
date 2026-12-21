import { expect, it, vi } from 'vitest'

import { createAccountSyncClient } from './client'

it('advertises permanent erasure support on memory feed requests', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
    cursor: 1,
    hasMore: false,
    changes: { chats: [], messages: [] },
  }))
  const client = createAccountSyncClient({ serverUrl: 'https://example.com', fetch })
  const response = await client.readChanges(0, ['character-memory'])
  expect(response.cursor).toBe(1)
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('X-AIRI-Memory-Protocol')).toBe('2')
})
