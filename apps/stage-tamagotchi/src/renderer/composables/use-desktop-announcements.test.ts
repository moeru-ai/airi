import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, nextTick, onScopeDispose, ref, shallowRef } from 'vue'

import { useDesktopAnnouncements } from './use-desktop-announcements'

const flagOn = ref(false)
const pollingScopes = { started: 0, stopped: 0 }
const announcementsCalls = vi.hoisted(() => [] as string[])

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ locale: ref('en') }),
}))

vi.mock('@proj-airi/stage-ui/stores/feature-flags', () => ({
  useFeatureFlagsStore: () => ({ isEnabled: (key: string) => key === 'cloud-announcements' && flagOn.value }),
}))

vi.mock('@proj-airi/stage-ui/stores/auth', () => ({
  useAuthStore: () => ({ isAuthenticated: false, hasCredentials: false, user: undefined }),
}))

vi.mock('@proj-airi/stage-ui/composables/announcements', () => ({
  useAnnouncements: (client: string) => {
    announcementsCalls.push(client)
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
}))

describe('useDesktopAnnouncements', () => {
  afterEach(() => {
    flagOn.value = false
    pollingScopes.started = 0
    pollingScopes.stopped = 0
    announcementsCalls.length = 0
  })

  it('reads Cloud only while the flag is on and tracks unread items for the desktop client', async () => {
    const scope = effectScope()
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

    expect(announcementsCalls).toEqual(['desktop'])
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

    scope.stop()
    expect(pollingScopes.stopped).toBe(1)
  })
})
