import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, nextTick, onScopeDispose, ref, shallowRef } from 'vue'

import { useDesktopAnnouncements } from './use-desktop-announcements'

const flagOn = ref(false)
const pollingScopes = { started: 0, stopped: 0 }
const announcementsCalls = vi.hoisted(() => [] as Array<{ client: string, clientVersion?: { value: string | null } }>)
const mockGetAppVersion = vi.hoisted(() => vi.fn<() => Promise<string>>(async () => '0.16.2'))
const mockBuildInfoVersion = vi.hoisted(() => ({ value: '0.16.1' }))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ locale: ref('en') }),
}))

vi.mock('@proj-airi/electron-vueuse', () => ({
  useElectronEventaInvoke: () => mockGetAppVersion,
}))

vi.mock('@proj-airi/stage-ui/composables', () => ({
  useBuildInfo: () => ({ version: mockBuildInfoVersion.value }),
}))

vi.mock('@proj-airi/stage-ui/stores/feature-flags', () => ({
  useFeatureFlagsStore: () => ({ isEnabled: (key: string) => key === 'cloud-announcements' && flagOn.value }),
}))

vi.mock('@proj-airi/stage-ui/stores/auth', () => ({
  useAuthStore: () => ({ isAuthenticated: false, hasCredentials: false, user: undefined }),
}))

vi.mock('@proj-airi/stage-ui/composables/announcements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proj-airi/stage-ui/composables/announcements')>()
  return {
    normalizeAnnouncementClientVersion: actual.normalizeAnnouncementClientVersion,
    useAnnouncements: (client: string, _locale: unknown, options?: { clientVersion?: { value: string | null } }) => {
      announcementsCalls.push({ client, clientVersion: options?.clientVersion })
      pollingScopes.started++
      onScopeDispose(() => pollingScopes.stopped++)
      return {
        loading: shallowRef(false),
        error: shallowRef(null),
        refresh: async () => {},
        announcements: shallowRef([
          { id: 'a-1', title: 'First' },
          { id: 'a-2', title: 'Second', autoOpen: true },
        ]),
      }
    },
    useAnnouncementReadState: (announcements: { value: Array<{ id: string, autoOpen?: boolean }> }) => {
      const seen = ref<string[]>([])
      const dismissed = ref<string[]>([])
      return {
        unreadAnnouncements: computed(() => announcements.value.filter(item => !seen.value.includes(item.id))),
        nextAutoOpenAnnouncement: computed(() => announcements.value.find(item =>
          item.autoOpen && !seen.value.includes(item.id) && !dismissed.value.includes(item.id))),
        markSeen: (id: string) => {
          seen.value = [...seen.value, id]
        },
        markAutoOpenDismissed: (ids: string[]) => {
          dismissed.value = [...dismissed.value, ...ids]
        },
      }
    },
  }
})

describe('useDesktopAnnouncements', () => {
  afterEach(() => {
    flagOn.value = false
    pollingScopes.started = 0
    pollingScopes.stopped = 0
    announcementsCalls.length = 0
    mockGetAppVersion.mockReset()
    mockGetAppVersion.mockResolvedValue('0.16.2')
    mockBuildInfoVersion.value = '0.16.1'
  })

  it('reads Cloud only while the flag is on and tracks unread items for the desktop client', async () => {
    const scope = effectScope()
    try {
      const state = scope.run(() => useDesktopAnnouncements())!

      // Flag off: no Cloud polling, and nothing shows.
      expect(announcementsCalls).toEqual([])
      expect(state.enabled.value).toBe(false)
      expect(state.announcements.value).toEqual([])
      expect(state.hasUnread.value).toBe(false)
      expect(state.nextAutoOpenAnnouncement.value).toBeUndefined()
      // Nothing loads while the flag is off, so the window shows no spinner.
      expect(state.loading.value).toBe(false)
      expect(state.failed.value).toBe(false)

      flagOn.value = true
      await nextTick()
      await vi.waitFor(() => {
        expect(announcementsCalls[0]?.clientVersion?.value).toBe('0.16.2')
      })

      expect(announcementsCalls.map(call => call.client)).toEqual(['desktop'])
      expect(state.announcements.value.map(item => item.id)).toEqual(['a-1', 'a-2'])
      expect(state.hasUnread.value).toBe(true)

      // Cloud marks a-2 to open by itself on desktop. Once the window opened it, it does not open again.
      expect(state.nextAutoOpenAnnouncement.value?.id).toBe('a-2')
      state.markAutoOpenDismissed(['a-2'])
      expect(state.nextAutoOpenAnnouncement.value).toBeUndefined()

      state.markSeen('a-1')
      expect([...state.unreadIds.value]).toEqual(['a-2'])
      state.markSeen('a-2')
      expect(state.hasUnread.value).toBe(false)

      // Flag off again: the polling scope stops and the lists clear.
      flagOn.value = false
      await nextTick()
      expect(pollingScopes.stopped).toBe(1)
      expect(state.announcements.value).toEqual([])
      expect(state.hasUnread.value).toBe(false)
    }
    finally {
      scope.stop()
    }
    expect(pollingScopes.stopped).toBe(1)
  })

  it('falls back to buildInfo version if Electron version IPC fails', async () => {
    mockGetAppVersion.mockRejectedValueOnce(new Error('ipc unavailable'))
    mockBuildInfoVersion.value = '0.16.1'

    const scope = effectScope()
    try {
      scope.run(() => useDesktopAnnouncements())
      flagOn.value = true
      await nextTick()
      await vi.waitFor(() => {
        expect(announcementsCalls[0]?.clientVersion?.value).toBe('0.16.1')
      })
      expect(announcementsCalls).toHaveLength(1)
    }
    finally {
      scope.stop()
    }
  })
})
