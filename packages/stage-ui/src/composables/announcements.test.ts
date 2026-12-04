import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import { isAnnouncementActive, parseAnnouncements, useAnnouncements } from './announcements'

const mockListAnnouncements = vi.hoisted(() => vi.fn())
const mockGetCloudUrl = vi.hoisted(() => vi.fn(() => 'https://cloud.example.test'))

vi.mock('@proj-airi/cloud-client', () => ({
  announcementServiceListAnnouncements: mockListAnnouncements,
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
})
