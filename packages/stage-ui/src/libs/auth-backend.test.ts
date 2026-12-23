import type { AuthSessionBackend, AuthSessionSnapshot } from './auth-backend'

import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '../stores/auth'
import { registerAuthSessionBackend } from './auth-backend'
import { authedFetch } from './auth-fetch'
import { createMemoryErasureClient, createMemorySyncClient } from './memory-sync'

function createTestBackend(mode: 'cookie' | 'token', initial?: Partial<AuthSessionSnapshot>) {
  let snapshot: AuthSessionSnapshot = {
    user: null,
    session: null,
    token: null,
    sessionVersion: 1,
    verifiedSessionVersion: 1,
    needsLogin: false,
    ...initial,
  }
  const listeners = new Set<(next: AuthSessionSnapshot) => void>()

  const backend: AuthSessionBackend & { emit: (next: Partial<AuthSessionSnapshot>) => void } = {
    mode,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(patch) {
      snapshot = { ...snapshot, ...patch }
      for (const listener of listeners)
        listener(snapshot)
    },
    initialize: vi.fn(async () => {}),
    fetchSession: vi.fn(async () => true),
    signOut: vi.fn(async () => {}),
    getAccessToken: vi.fn(async () => snapshot.token),
    refreshAccessToken: vi.fn(async () => 'refreshed-token'),
    expireSession: vi.fn(async () => {}),
    clearAllAuthState: vi.fn(async () => {}),
    requestLogin: vi.fn(async () => {}),
    consumeLoginRequest: vi.fn(async () => true),
  }
  return backend
}

describe('authSessionBackend integration', () => {
  let pinia: ReturnType<typeof createPinia>

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    registerAuthSessionBackend(null)
    disposePinia(pinia)
    vi.unstubAllGlobals()
  })

  it('cancels a memory upload while the token backend still has the request', async () => {
    const backend = createTestBackend('token')
    const token = Promise.withResolvers<string>()
    vi.mocked(backend.getAccessToken).mockReturnValueOnce(token.promise)
    registerAuthSessionBackend(backend)
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    const client = createMemorySyncClient({
      serverUrl: 'https://example.com',
      path: '/api/v1/character-memories',
      fetch: authedFetch,
      signal: controller.signal,
    })
    const upload = client.push('card', [{ key: '/fact', baseRevision: 0, value: { body: 'tea', description: 'drink', updatedAt: 1 } }])

    expect(backend.getAccessToken).toHaveBeenCalledOnce()
    controller.abort()
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' })
    token.resolve('available')
    await token.promise
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not retry a memory erasure after cancellation during a 401 refresh', async () => {
    const backend = createTestBackend('token', { token: 'initial' })
    const refresh = Promise.withResolvers<string>()
    const started = Promise.withResolvers<void>()
    vi.mocked(backend.refreshAccessToken).mockImplementationOnce(() => {
      started.resolve()
      return refresh.promise
    })
    registerAuthSessionBackend(backend)
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()
    const client = createMemoryErasureClient({
      serverUrl: 'https://example.com',
      path: '/api/v1/character-memories',
      fetch: authedFetch,
      signal: controller.signal,
    })

    const erase = client.erase(['fact'])
    await started.promise
    controller.abort()
    refresh.resolve('renewed')
    await expect(erase).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][1]?.method).toBe('POST')
  })

  it('uses credentials: include without Bearer headers or 401 refresh loops in cookie mode', async () => {
    const backend = createTestBackend('cookie', {
      user: { id: 'cookie-user' } as AuthSessionSnapshot['user'],
      session: { id: 'cookie-sess' } as AuthSessionSnapshot['session'],
      token: null,
    })
    registerAuthSessionBackend(backend)

    // Only the request under test answers 401. The store's own requests, for example the credit
    // refresh, must not add a session refresh after the counts reset.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => String(input).includes('/api/v1/test-cookie')
      ? new Response('unauthorized', { status: 401 })
      : Response.json({ flux: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    const store = useAuthStore()
    expect(store.authMode).toBe('cookie')
    expect(store.isAuthenticated).toBe(true)
    expect(store.hasCredentials).toBe(true)

    await Promise.resolve()
    fetchMock.mockClear()
    vi.mocked(backend.fetchSession).mockClear()
    const res = await authedFetch('https://api.airi.build/api/v1/test-cookie')
    expect(res.status).toBe(401)
    const testCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/v1/test-cookie'))
    expect(testCalls).toHaveLength(1)
    const init = testCalls[0]![1]!
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('Authorization')).toBeNull()
    expect(backend.refreshAccessToken).not.toHaveBeenCalled()
    expect(backend.fetchSession).toHaveBeenCalledTimes(1)
  })

  it('delegates token retrieval and 401 refresh to an external token backend without localStorage', async () => {
    const backend = createTestBackend('token', {
      user: { id: 'electron-user' } as AuthSessionSnapshot['user'],
      session: { id: 'electron-sess' } as AuthSessionSnapshot['session'],
      token: 'initial-token',
    })
    registerAuthSessionBackend(backend)

    // The store also refreshes the credits, so the responses and the calls belong to the request under test.
    const testStatuses = [401, 200]
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => String(input).includes('/api/v1/test-token')
      ? new Response('test', { status: testStatuses.shift() })
      : Response.json({ flux: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    const store = useAuthStore()
    expect(store.authMode).toBe('token')
    expect(store.token).toBe('initial-token')

    const res = await authedFetch('https://api.airi.build/api/v1/test-token')
    expect(res.status).toBe(200)
    expect(backend.getAccessToken).toHaveBeenCalledWith(1)
    expect(backend.refreshAccessToken).toHaveBeenCalledWith(1, 'initial-token')
    const testCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/v1/test-token'))
    expect(testCalls).toHaveLength(2)
    expect(new Headers(testCalls[1]![1]!.headers).get('Authorization')).toBe('Bearer refreshed-token')

    backend.emit({ token: 'refreshed-token' })
    expect(store.token).toBe('refreshed-token')
  })

  it('falls back to SERVER_URL when window.location.origin is opaque null (Capacitor)', async () => {
    const backend = createTestBackend('token', {
      user: { id: 'mobile-user' } as AuthSessionSnapshot['user'],
      session: { id: 'mobile-sess' } as AuthSessionSnapshot['session'],
      token: 'mobile-token',
    })
    registerAuthSessionBackend(backend)

    const originalWindow = globalThis.window
    vi.stubGlobal('window', { location: { origin: 'null' } })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ flux: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    try {
      useAuthStore()
      const res = await authedFetch('https://api.airi.build/api/v1/test-opaque')
      expect(res.status).toBe(200)
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/v1/test-opaque'))).toHaveLength(1)
    }
    finally {
      vi.stubGlobal('window', originalWindow)
    }
  })
})
