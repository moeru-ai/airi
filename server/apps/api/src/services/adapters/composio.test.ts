import { describe, expect, it, vi } from 'vitest'

import { createComposioClientAdapter } from './composio'

function createMemoryRedis() {
  const store = new Map<string, string>()
  return {
    store,
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value)
      return 'OK' as const
    }),
    del: vi.fn(async (key: string) => {
      return store.delete(key) ? 1 : 0
    }),
  }
}

describe('createComposioClientAdapter', () => {
  it('reports unavailable when apiKey is missing', () => {
    const redis = createMemoryRedis()
    const adapter = createComposioClientAdapter({ apiKey: null, redis })

    expect(adapter.isAvailable()).toBe(false)
  })

  it('caches per-user session ids in Redis and recreates on stale session errors', async () => {
    const redis = createMemoryRedis()
    const staleToolkits = vi.fn(async () => {
      const err = Object.assign(new Error('Session not found'), { status: 404 })
      throw err
    })
    const freshToolkits = vi.fn(async () => ({
      items: [{
        slug: 'GMAIL',
        name: 'Gmail',
        logo: 'https://example.com/gmail.png',
        isNoAuth: false,
        connection: {
          isActive: true,
          connectedAccount: { id: 'ca_1', status: 'ACTIVE' },
        },
      }],
      cursor: undefined,
      totalPages: 1,
    }))

    const create = vi.fn(async () => ({
      sessionId: 'sess_fresh',
      toolkits: freshToolkits,
    }))
    const use = vi.fn(async () => ({
      sessionId: 'sess_stale',
      toolkits: staleToolkits,
    }))

    redis.store.set('composio:session:user-1', 'sess_stale')

    const adapter = createComposioClientAdapter({
      apiKey: 'ak_test',
      redis,
      sdkFactory: () => ({ create, use } as never),
    })

    const result = await adapter.listToolkits('user-1')

    expect(use).toHaveBeenCalledWith('sess_stale')
    expect(create).toHaveBeenCalledWith('user-1', { sandbox: { enable: false } })
    expect(redis.store.get('composio:session:user-1')).toBe('sess_fresh')
    expect(result.records).toEqual([{
      slug: 'gmail',
      name: 'Gmail',
      logo: 'https://example.com/gmail.png',
      isNoAuth: false,
      isConnected: true,
      connectedAccountId: 'ca_1',
      connectionStatus: 'ACTIVE',
    }])
  })

  it('verifies connected account ownership before deleting', async () => {
    const redis = createMemoryRedis()
    const listAccounts = vi.fn(async () => ({
      items: [{ id: 'ca_owned' }],
      nextCursor: null,
    }))
    const deleteAccount = vi.fn(async () => ({ success: true }))

    const adapter = createComposioClientAdapter({
      apiKey: 'ak_test',
      redis,
      sdkFactory: () => ({
        connectedAccounts: {
          list: listAccounts,
          delete: deleteAccount,
        },
      } as never),
    })

    const denied = await adapter.disconnectAccount('user-1', 'ca_other_user')
    expect(denied).toBe(false)
    expect(deleteAccount).not.toHaveBeenCalled()

    const allowed = await adapter.disconnectAccount('user-1', 'ca_owned')
    expect(allowed).toBe(true)
    expect(deleteAccount).toHaveBeenCalledWith('ca_owned')
  })

  it('clears cached session and deletes every owned connected account on user deletion', async () => {
    const redis = createMemoryRedis()
    redis.store.set('composio:session:user-1', 'sess_1')

    const listAccounts = vi.fn(async () => ({
      items: [{ id: 'ca_1' }, { id: 'ca_2' }],
      nextCursor: null,
    }))
    const deleteAccount = vi.fn(async () => ({ success: true }))

    const adapter = createComposioClientAdapter({
      apiKey: 'ak_test',
      redis,
      sdkFactory: () => ({
        connectedAccounts: {
          list: listAccounts,
          delete: deleteAccount,
        },
      } as never),
    })

    await adapter.deleteAllForUser('user-1')

    expect(redis.store.has('composio:session:user-1')).toBe(false)
    expect(deleteAccount).toHaveBeenCalledWith('ca_1')
    expect(deleteAccount).toHaveBeenCalledWith('ca_2')
  })
})
