import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import {
  DISMISSED_AUTO_OPEN_STORAGE_KEY,
  isAnnouncementActive,
  normalizeAnnouncementClientVersion,
  parseAnnouncements,
  SEEN_ANNOUNCEMENTS_STORAGE_KEY,
  useAnnouncementReadState,
  useAnnouncements,
} from './announcements'

const mockListAnnouncements = vi.hoisted(() => vi.fn())
const mockGetAnnouncementReads = vi.hoisted(() => vi.fn())
const mockMarkAnnouncementsRead = vi.hoisted(() => vi.fn())
const mockGetCloudUrl = vi.hoisted(() => vi.fn(() => 'https://cloud.example.test'))
const mockAuthedFetch = vi.hoisted(() => vi.fn())

vi.mock('@proj-airi/cloud-client', () => ({
  announcementServiceListAnnouncements: mockListAnnouncements,
  announcementReadServiceGetAnnouncementReads: mockGetAnnouncementReads,
  announcementReadServiceMarkAnnouncementsRead: mockMarkAnnouncementsRead,
}))

vi.mock('../libs/auth-fetch', () => ({
  authedFetch: mockAuthedFetch,
}))

vi.mock('../libs/server', () => ({
  getCloudUrl: mockGetCloudUrl,
}))

function createAnnouncement(overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === 'string' ? overrides.id : 'ann-1'
  return {
    id,
    locale: 'en',
    layout: 'portrait',
    title: 'Spring Update',
    body: 'New features are now live.',
    coverUrl: `/v1/announcements/${encodeURIComponent(id)}/cover`,
    actionLabel: 'Read notes',
    actionUrl: 'https://example.com/notes',
    startsAt: '2026-12-01T00:00:00Z',
    endsAt: '2026-12-31T00:00:00Z',
    ...overrides,
  }
}

describe('parseAnnouncements', () => {
  it('resolves Cloud-relative covers for both direct and Web BFF proxy bases', () => {
    const direct = parseAnnouncements({ announcements: [createAnnouncement()] }, 'https://cloud.example.test')
    expect(direct).toHaveLength(1)
    expect(direct[0]?.coverUrl).toBe('https://cloud.example.test/v1/announcements/ann-1/cover')

    const bff = parseAnnouncements({ announcements: [createAnnouncement()] }, 'https://airi.example.test/cloud')
    expect(bff).toHaveLength(1)
    expect(bff[0]?.coverUrl).toBe('https://airi.example.test/cloud/v1/announcements/ann-1/cover')
  })

  it('skips invalid entries without hiding valid siblings', () => {
    const items = parseAnnouncements({
      announcements: [
        createAnnouncement({ id: 'bad-cover', coverUrl: 'https://evil.example.com/v1/announcements/bad-cover/cover' }),
        createAnnouncement({ id: 'bad-action-scheme', actionUrl: 'javascript:alert(1)' }),
        createAnnouncement({ id: 'missing-action-label', actionLabel: '', actionUrl: 'https://example.com/notes' }),
        createAnnouncement({ id: 'bad-layout', layout: 'banner' }),
        createAnnouncement({ id: 'bad-expiry', endsAt: 'not-a-date' }),
        createAnnouncement({ id: 'valid-item', coverUrl: '', actionLabel: '', actionUrl: '' }),
      ],
    }, 'https://cloud.example.test')

    expect(items.map(item => item.id)).toEqual(['valid-item'])
  })

  it('accepts an empty ProtoJSON envelope and throws on malformed envelopes', () => {
    expect(parseAnnouncements({}, 'https://cloud.example.test')).toEqual([])
    expect(() => parseAnnouncements({ announcements: 'invalid' }, 'https://cloud.example.test')).toThrow()
    expect(() => parseAnnouncements(null, 'https://cloud.example.test')).toThrow()
  })

  it('parses autoOpen and treats omitted ProtoJSON false as false', () => {
    const items = parseAnnouncements({
      announcements: [
        createAnnouncement({ id: 'auto-on', autoOpen: true }),
        createAnnouncement({ id: 'auto-omitted' }),
        createAnnouncement({ id: 'auto-off', autoOpen: false }),
      ],
    }, 'https://cloud.example.test')

    expect(items.map(item => ({ id: item.id, autoOpen: item.autoOpen }))).toEqual([
      { id: 'auto-on', autoOpen: true },
      { id: 'auto-omitted', autoOpen: false },
      { id: 'auto-off', autoOpen: false },
    ])
  })
})

describe('isAnnouncementActive', () => {
  it('treats startsAt as inclusive and endsAt as exclusive', () => {
    const item = parseAnnouncements({ announcements: [createAnnouncement()] }, 'https://cloud.example.test')[0]!

    expect(isAnnouncementActive(item, new Date('2026-11-30T23:59:59Z'))).toBe(false)
    expect(isAnnouncementActive(item, new Date('2026-12-01T00:00:00Z'))).toBe(true)
    expect(isAnnouncementActive(item, new Date('2026-12-30T23:59:59Z'))).toBe(true)
    expect(isAnnouncementActive(item, new Date('2026-12-31T00:00:00Z'))).toBe(false)
  })

  it('keeps announcements without endsAt active after startsAt', () => {
    const item = parseAnnouncements({
      announcements: [createAnnouncement({ endsAt: '' })],
    }, 'https://cloud.example.test')[0]!

    expect(isAnnouncementActive(item, new Date('2030-01-01T00:00:00Z'))).toBe(true)
  })
})

describe('useAnnouncements', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'))
    mockListAnnouncements.mockReset()
    mockGetCloudUrl.mockReturnValue('https://airi.example.test/cloud')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('loads announcements for the requested client and locale and drops expired entries', async () => {
    mockListAnnouncements.mockResolvedValueOnce({
      data: {
        announcements: [
          createAnnouncement({
            id: 'expiring',
            startsAt: '2026-12-05T00:00:00Z',
            endsAt: '2026-12-05T00:00:05Z',
          }),
        ],
      },
    })

    const scope = effectScope()
    const state = scope.run(() => useAnnouncements('web', 'en'))!

    await vi.advanceTimersByTimeAsync(0)
    expect(state.announcements.value).toHaveLength(1)
    expect(mockListAnnouncements).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'https://airi.example.test/cloud',
      credentials: 'omit',
      query: { client: 'web', locale: 'en', limit: 100 },
      throwOnError: true,
    }))

    await vi.advanceTimersByTimeAsync(5_000)
    await nextTick()
    expect(state.announcements.value).toHaveLength(0)

    scope.stop()
  })

  it('aborts stale requests and clears old-language items when locale changes', async () => {
    const signals: AbortSignal[] = []
    let resolveFirst!: (value: unknown) => void

    mockListAnnouncements
      .mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        return new Promise((resolve) => {
          resolveFirst = resolve
        })
      })
      .mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        return Promise.resolve({
          data: {
            announcements: [createAnnouncement({ id: 'zh-1', locale: 'zh-Hans', title: '更新公告' })],
          },
        })
      })

    const locale = ref('en')
    const scope = effectScope()
    const state = scope.run(() => useAnnouncements('web', locale))!

    await nextTick()
    expect(signals).toHaveLength(1)

    locale.value = 'zh-Hans'
    await nextTick()
    expect(signals[0]?.aborted).toBe(true)

    resolveFirst({ data: { announcements: [createAnnouncement({ id: 'en-stale' })] } })
    await vi.advanceTimersByTimeAsync(0)
    expect(state.announcements.value.map(item => item.id)).toEqual(['zh-1'])

    scope.stop()
  })

  it('clears stale items and records the error when refresh fails', async () => {
    mockListAnnouncements
      .mockResolvedValueOnce({
        data: { announcements: [createAnnouncement({ id: 'ok-1' })] },
      })
      .mockRejectedValueOnce(new Error('Cloud unavailable'))

    const scope = effectScope()
    const state = scope.run(() => useAnnouncements('web', 'en'))!

    await vi.advanceTimersByTimeAsync(0)
    expect(state.announcements.value).toHaveLength(1)

    await state.refresh()
    expect(state.announcements.value).toEqual([])
    expect(state.error.value).toBeInstanceOf(Error)

    scope.stop()
  })

  it('waits while clientVersion is null and forwards normalized SemVer once resolved', async () => {
    mockListAnnouncements.mockResolvedValueOnce({
      data: { announcements: [createAnnouncement({ id: 'v16-only' })] },
    })

    const clientVersion = ref<string | null>(null)
    const scope = effectScope()
    const state = scope.run(() => useAnnouncements('desktop', 'en', { clientVersion }))!

    await vi.advanceTimersByTimeAsync(0)
    expect(mockListAnnouncements).not.toHaveBeenCalled()
    expect(state.loading.value).toBe(true)

    clientVersion.value = 'v0.16.1'
    await vi.advanceTimersByTimeAsync(0)
    expect(mockListAnnouncements).toHaveBeenCalledTimes(1)
    expect(mockListAnnouncements).toHaveBeenCalledWith(expect.objectContaining({
      query: { client: 'desktop', locale: 'en', limit: 100, clientVersion: '0.16.1' },
    }))
    expect(state.loading.value).toBe(false)
    expect(state.announcements.value.map(item => item.id)).toEqual(['v16-only'])

    scope.stop()
  })

  it('omits clientVersion for dev placeholder or invalid version strings', async () => {
    expect(normalizeAnnouncementClientVersion('v0.16.0-beta.2')).toBe('0.16.0-beta.2')
    expect(normalizeAnnouncementClientVersion('0.0.0')).toBe('')
    expect(normalizeAnnouncementClientVersion('0.16.1 (abc1234)')).toBe('')
    expect(normalizeAnnouncementClientVersion('dev')).toBe('')

    mockListAnnouncements.mockResolvedValueOnce({
      data: { announcements: [] },
    })

    const scope = effectScope()
    scope.run(() => useAnnouncements('desktop', 'en', { clientVersion: '0.0.0' }))
    await vi.advanceTimersByTimeAsync(0)

    expect(mockListAnnouncements).toHaveBeenCalledWith(expect.objectContaining({
      query: { client: 'desktop', locale: 'en', limit: 100 },
    }))

    scope.stop()
  })
})

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  }
}

describe('useAnnouncementReadState', () => {
  beforeEach(() => {
    mockGetAnnouncementReads.mockReset()
    mockMarkAnnouncementsRead.mockReset()
    mockGetCloudUrl.mockReturnValue('https://airi.example.test/cloud')
  })

  it('selects unread auto-open announcements and stops re-opening after seen or dismissed for guests', () => {
    const storage = createMemoryStorage()
    const list = ref(parseAnnouncements({
      announcements: [
        createAnnouncement({ id: 'manual-only', autoOpen: false }),
        createAnnouncement({ id: 'auto-1', autoOpen: true }),
        createAnnouncement({ id: 'auto-2', autoOpen: true }),
      ],
    }, 'https://cloud.example.test'))

    const scope = effectScope()
    const state = scope.run(() => useAnnouncementReadState(list, { signedIn: false, storage }))!

    expect(state.readsReady.value).toBe(true)
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('auto-1')

    state.markSeen('auto-1')
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('auto-2')

    state.markAutoOpenDismissed(['auto-1', 'auto-2'])
    expect(state.nextAutoOpenAnnouncement.value).toBeUndefined()
    expect(state.hasUnread.value).toBe(true)

    state.markSeen('manual-only')
    state.markSeen('auto-2')
    expect(state.hasUnread.value).toBe(false)

    // New auto-open announcement published later still auto-opens.
    list.value = parseAnnouncements({
      announcements: [
        createAnnouncement({ id: 'auto-3', autoOpen: true }),
      ],
    }, 'https://cloud.example.test')
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('auto-3')

    scope.stop()

    // Reloading with the same storage preserves seen and dismissed state.
    const reloadedScope = effectScope()
    const reloaded = reloadedScope.run(() => useAnnouncementReadState(
      parseAnnouncements({
        announcements: [
          createAnnouncement({ id: 'auto-1', autoOpen: true }),
          createAnnouncement({ id: 'auto-2', autoOpen: true }),
        ],
      }, 'https://cloud.example.test'),
      { signedIn: false, storage },
    ))!
    expect(reloaded.hasUnread.value).toBe(false)
    expect(reloaded.nextAutoOpenAnnouncement.value).toBeUndefined()
    reloadedScope.stop()
  })

  it('recovers cleanly from malformed localStorage entries', () => {
    const storage = createMemoryStorage({
      [SEEN_ANNOUNCEMENTS_STORAGE_KEY]: '{not-json',
      [DISMISSED_AUTO_OPEN_STORAGE_KEY]: '123',
    })

    const list = ref(parseAnnouncements({
      announcements: [createAnnouncement({ id: 'fresh-1', autoOpen: true })],
    }, 'https://cloud.example.test'))

    const scope = effectScope()
    const state = scope.run(() => useAnnouncementReadState(list, { signedIn: false, storage }))!

    expect(state.seenIds.value).toEqual([])
    expect(state.dismissedAutoOpenIds.value).toEqual([])
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('fresh-1')

    scope.stop()
  })

  it('waits for Cloud reads on signed-in accounts, syncs markSeen, and isolates accounts', async () => {
    let resolveReads!: (value: unknown) => void
    mockGetAnnouncementReads
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReads = resolve }))
      .mockResolvedValueOnce({ data: { announcementIds: [] } })
    mockMarkAnnouncementsRead.mockResolvedValue({ data: { announcementIds: ['auto-2'] } })

    const storage = createMemoryStorage()
    const signedIn = ref(true)
    const accountId = ref('user-a')
    const list = ref(parseAnnouncements({
      announcements: [
        createAnnouncement({ id: 'auto-1', autoOpen: true }),
        createAnnouncement({ id: 'auto-2', autoOpen: true }),
      ],
    }, 'https://cloud.example.test'))

    const scope = effectScope()
    const state = scope.run(() => useAnnouncementReadState(list, { signedIn, accountId, storage }))!

    // While initial Cloud read fetch is in flight, neither auto-open nor unread dot flashes.
    expect(state.readsReady.value).toBe(false)
    expect(state.hasUnread.value).toBe(false)
    expect(state.nextAutoOpenAnnouncement.value).toBeUndefined()

    // Server reports auto-1 was already read on another device.
    resolveReads({ data: { announcementIds: ['auto-1'] } })
    await Promise.resolve()
    await nextTick()

    expect(state.readsReady.value).toBe(true)
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('auto-2')

    // Marking auto-2 seen updates state optimistically and posts to Cloud.
    state.markSeen('auto-2')
    expect(state.hasUnread.value).toBe(false)
    expect(mockMarkAnnouncementsRead).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'https://airi.example.test/cloud',
      fetch: mockAuthedFetch,
      body: { announcementIds: ['auto-2'] },
      throwOnError: true,
    }))

    // Switching to another account reloads read state cleanly for the new user.
    accountId.value = 'user-b'
    await nextTick()
    await Promise.resolve()
    await nextTick()

    expect(state.readsReady.value).toBe(true)
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('auto-1')

    scope.stop()
  })

  it('fails open if Cloud read sync request fails', async () => {
    mockGetAnnouncementReads.mockRejectedValueOnce(new Error('network down'))

    const storage = createMemoryStorage()
    const list = ref(parseAnnouncements({
      announcements: [createAnnouncement({ id: 'auto-1', autoOpen: true })],
    }, 'https://cloud.example.test'))

    const scope = effectScope()
    const state = scope.run(() => useAnnouncementReadState(list, { signedIn: true, accountId: 'user-a', storage }))!

    await Promise.resolve()
    await nextTick()

    expect(state.readsReady.value).toBe(true)
    expect(state.hasUnread.value).toBe(true)
    expect(state.nextAutoOpenAnnouncement.value?.id).toBe('auto-1')

    scope.stop()
  })

  it('retries failed read writes on refresh and preserves local reads against stale GET responses', async () => {
    let resolveStaleGet!: (value: unknown) => void
    mockGetAnnouncementReads
      .mockResolvedValueOnce({ data: { announcementIds: [] } })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleGet = resolve }))
      .mockResolvedValueOnce({ data: { announcementIds: ['auto-1'] } })
    mockMarkAnnouncementsRead
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ data: { announcementIds: ['auto-1'] } })

    const storage = createMemoryStorage()
    const list = ref(parseAnnouncements({
      announcements: [createAnnouncement({ id: 'auto-1', autoOpen: true })],
    }, 'https://cloud.example.test'))

    const scope = effectScope()
    const state = scope.run(() => useAnnouncementReadState(list, { signedIn: true, accountId: 'user-a', storage }))!
    await Promise.resolve()
    await nextTick()

    // Initial write fails offline, then a subsequent refresh retries the pending mark.
    state.markSeen('auto-1')
    await Promise.resolve()
    await nextTick()
    expect(state.hasUnread.value).toBe(false)

    const staleRefresh = state.refreshServerReads()
    await Promise.resolve()
    await nextTick()
    expect(mockMarkAnnouncementsRead).toHaveBeenCalledTimes(2)

    // Even if the GET captured an older empty snapshot, local monotonic read state stays read.
    resolveStaleGet({ data: { announcementIds: [] } })
    await staleRefresh
    expect(state.hasUnread.value).toBe(false)

    scope.stop()
  })
})
