import type { AuthStoredCredentials } from './auth-storage'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ElectronMainAuthManager } from './auth-manager'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}))

function createMemoryStorage(initial: AuthStoredCredentials | null = null) {
  let stored = initial
  return {
    get current() {
      return stored
    },
    load: vi.fn(() => stored),
    save: vi.fn((next: AuthStoredCredentials) => {
      stored = next
    }),
    clear: vi.fn(() => {
      stored = null
    }),
  }
}

function sessionPayload(id: string) {
  return {
    user: { id, email: `${id}@example.com`, name: id },
    session: { id: `sess-${id}`, userId: id },
  }
}

describe('electronMainAuthManager', () => {
  const managers: ElectronMainAuthManager[] = []

  function createManager(options: {
    storage?: ReturnType<typeof createMemoryStorage>
    fetchRequest: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  }) {
    const storage = options.storage ?? createMemoryStorage()
    const manager = new ElectronMainAuthManager({
      storage,
      serverUrl: 'https://api.airi.test',
      defaultClientId: 'airi-stage-electron',
      fetchRequest: options.fetchRequest,
    })
    managers.push(manager)
    return { manager, storage }
  }

  afterEach(() => {
    for (const manager of managers.splice(0))
      manager.dispose()
    vi.restoreAllMocks()
  })

  it('completes sign-in in main, persists encrypted credentials, and hides refresh/id tokens from snapshots', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/auth/get-session')
        return Response.json(sessionPayload('user-1'))
      return new Response(null, { status: 404 })
    })
    const { manager, storage } = createManager({ fetchRequest: fetchMock })
    const snapshots: unknown[] = []
    manager.subscribe(snapshot => snapshots.push(snapshot))

    const confirmed = await manager.completeSignIn({
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      idToken: 'id-1',
      expiresIn: 3600,
    })

    expect(confirmed).toBe(true)
    expect(storage.current?.refreshToken).toBe('rt-1')
    expect(storage.current?.idToken).toBe('id-1')

    const snapshot = manager.getSnapshot()
    expect(snapshot.user?.id).toBe('user-1')
    expect(snapshot.token).toBe('at-1')
    expect(snapshot.verifiedSessionVersion).toBe(snapshot.sessionVersion)
    expect('refreshToken' in snapshot).toBe(false)
    expect('idToken' in snapshot).toBe(false)
    expect(snapshots.length).toBeGreaterThan(0)
  })

  it('serializes concurrent refreshes and reuses rotated tokens on staggered 401s', async () => {
    let tokenCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/auth/oauth2/token') {
        tokenCalls += 1
        return Response.json({
          access_token: `at-${tokenCalls + 1}`,
          refresh_token: `rt-${tokenCalls + 1}`,
          expires_in: 3600,
        })
      }
      if (url.pathname === '/api/auth/get-session')
        return Response.json(sessionPayload('user-1'))
      return new Response(null, { status: 404 })
    })
    const { manager } = createManager({ fetchRequest: fetchMock })
    await manager.completeSignIn({ accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600 })

    const version = manager.getSnapshot().sessionVersion
    const [first, second] = await Promise.all([
      manager.refreshAccessToken(version, 'at-1'),
      manager.refreshAccessToken(version, 'at-1'),
    ])
    expect(first).toBe('at-2')
    expect(second).toBe('at-2')
    expect(tokenCalls).toBe(1)

    // Staggered 401 arriving after rotation reuses `at-2` without a second exchange.
    const staggered = await manager.refreshAccessToken(version, 'at-1')
    expect(staggered).toBe('at-2')
    expect(tokenCalls).toBe(1)
  })

  it('expires session on invalid_grant and preserves credentials on transient 503', async () => {
    let failMode: '503' | '400' = '503'
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/auth/get-session')
        return Response.json(sessionPayload('user-1'))
      if (url.pathname === '/api/auth/oauth2/token') {
        return failMode === '503'
          ? new Response('temporarily unavailable', { status: 503 })
          : Response.json({ error: 'invalid_grant' }, { status: 400 })
      }
      return new Response(null, { status: 404 })
    })
    const { manager, storage } = createManager({ fetchRequest: fetchMock })
    await manager.completeSignIn({ accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600 })

    expect(await manager.refreshAccessToken()).toBeNull()
    expect(storage.current?.refreshToken).toBe('rt-1')
    expect(manager.getSnapshot().needsLogin).toBe(false)

    failMode = '400'
    expect(await manager.refreshAccessToken()).toBeNull()
    expect(storage.current).toBeNull()
    expect(manager.getSnapshot().user).toBeNull()
    expect(manager.getSnapshot().needsLogin).toBe(true)
  })

  it('imports legacy renderer localStorage tokens once and revokes on signOut', async () => {
    const requests: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      requests.push(url.pathname)
      if (url.pathname === '/api/auth/get-session')
        return Response.json(sessionPayload('legacy-user'))
      return Response.json({})
    })
    const { manager, storage } = createManager({ fetchRequest: fetchMock })

    const imported = await manager.importLegacyTokens({
      accessToken: 'legacy-at',
      refreshToken: 'legacy-rt',
      idToken: 'legacy-id',
      oidcClientId: 'airi-stage-electron',
      tokenExpiry: Date.now() + 3600_000,
    })
    expect(imported).toBe(true)
    expect(storage.current?.refreshToken).toBe('legacy-rt')
    expect(manager.getSnapshot().user?.id).toBe('legacy-user')

    // Second import is a no-op once main already holds credentials.
    expect(await manager.importLegacyTokens({
      accessToken: 'other-at',
      refreshToken: 'other-rt',
      idToken: null,
      oidcClientId: 'airi-stage-electron',
      tokenExpiry: Date.now() + 3600_000,
    })).toBe(false)

    await manager.signOut()
    expect(storage.current).toBeNull()
    expect(manager.getSnapshot().user).toBeNull()
    await vi.waitFor(() => {
      expect(requests).toContain('/api/auth/oauth2/revoke')
      expect(requests).toContain('/api/auth/oauth2/end-session')
    })
  })

  it('coordinates login requests atomically across windows', async () => {
    const { manager } = createManager({ fetchRequest: vi.fn(async () => new Response(null, { status: 404 })) })
    await manager.requestLogin()
    expect(manager.getSnapshot().needsLogin).toBe(true)
    expect(await manager.consumeLoginRequest()).toBe(true)
    expect(await manager.consumeLoginRequest()).toBe(false)
    expect(manager.getSnapshot().needsLogin).toBe(false)
  })

  it('expires an access-token-only session when a 401 triggers refresh without refresh credentials', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/auth/get-session')
        return Response.json(sessionPayload('user-no-rt'))
      return new Response(null, { status: 404 })
    })
    const { manager, storage } = createManager({ fetchRequest: fetchMock })
    await manager.completeSignIn({ accessToken: 'at-only', expiresIn: 3600 })

    const version = manager.getSnapshot().sessionVersion
    expect(await manager.refreshAccessToken(version, 'at-only')).toBeNull()
    expect(storage.current).toBeNull()
    expect(manager.getSnapshot().user).toBeNull()
    expect(manager.getSnapshot().needsLogin).toBe(true)
  })

  it('returns an unexpired token when proactive refresh fails transiently', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/auth/get-session')
        return Response.json(sessionPayload('user-proactive'))
      if (url.pathname === '/api/auth/oauth2/token')
        return new Response('unavailable', { status: 503 })
      return new Response(null, { status: 404 })
    })
    const { manager } = createManager({ fetchRequest: fetchMock })
    // Expires in 10s (inside the 30s proactive lead window, but still valid).
    await manager.completeSignIn({ accessToken: 'at-expiring-soon', refreshToken: 'rt-1', expiresIn: 10 })

    const version = manager.getSnapshot().sessionVersion
    expect(await manager.getAccessToken(version)).toBe('at-expiring-soon')
  })
})
