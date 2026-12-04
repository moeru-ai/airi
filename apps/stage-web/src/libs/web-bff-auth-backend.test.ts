import { afterEach, describe, expect, it, vi } from 'vitest'

import { createWebBffAuthBackend } from './web-bff-auth-backend'

describe('webBffAuthBackend', () => {
  const backends: Array<{ dispose: () => void }> = []

  afterEach(() => {
    for (const backend of backends.splice(0))
      backend.dispose()
    vi.restoreAllMocks()
  })

  it('clears legacy localStorage keys and hydrates session via same-origin cookie', async () => {
    const store = new Map<string, string>([
      ['auth/v1/token', 'old-access'],
      ['auth/v1/refresh-token', 'old-refresh'],
    ])
    vi.stubGlobal('localStorage', {
      removeItem: (key: string) => store.delete(key),
      getItem: (key: string) => store.get(key) ?? null,
    })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(input).toBe('/api/auth/get-session')
      expect(init?.credentials).toBe('include')
      return Response.json({
        user: { id: 'user-1', name: 'Ada', email: 'ada@example.com' },
        session: { id: 'sess-1', userId: 'user-1' },
      })
    })

    const backend = createWebBffAuthBackend({ fetchImpl: fetchMock })
    backends.push(backend)

    await backend.initialize()
    expect(store.size).toBe(0)
    expect(backend.mode).toBe('cookie')
    expect(backend.getSnapshot().user?.id).toBe('user-1')
    expect(backend.getSnapshot().token).toBeNull()
    expect(await backend.getAccessToken()).toBeNull()
    expect(await backend.refreshAccessToken()).toBeNull()
  })

  it('clears state on signOut, calls /api/auth/sign-out, and passes prompt=login on subsequent signIn', async () => {
    const navigated: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (input === '/api/auth/get-session') {
        return Response.json({
          user: { id: 'user-1', name: 'Ada' },
          session: { id: 'sess-1', userId: 'user-1' },
        })
      }
      return Response.json({ success: true })
    })

    const backend = createWebBffAuthBackend({
      fetchImpl: fetchMock,
      navigate: url => navigated.push(url),
    })
    backends.push(backend)

    await backend.initialize()
    expect(backend.getSnapshot().user?.id).toBe('user-1')

    await backend.signOut()
    expect(backend.getSnapshot().user).toBeNull()
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/sign-out', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
    }))

    await backend.signIn?.()
    expect(navigated[0]).toContain('/api/auth/login?')
    expect(navigated[0]).toContain('prompt=login')
  })

  it('preserves existing session when /api/auth/get-session fails with a transient 503', async () => {
    let fail = false
    const fetchMock = vi.fn(async () => {
      if (fail)
        return new Response('unavailable', { status: 503 })
      return Response.json({
        user: { id: 'user-1', name: 'Ada' },
        session: { id: 'sess-1', userId: 'user-1' },
      })
    })

    const backend = createWebBffAuthBackend({ fetchImpl: fetchMock })
    backends.push(backend)

    await backend.initialize()
    expect(backend.getSnapshot().user?.id).toBe('user-1')

    fail = true
    expect(await backend.fetchSession()).toBe(true)
    expect(backend.getSnapshot().user?.id).toBe('user-1')
  })
})
