import type { Session, User } from 'better-auth'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { defineComponent, h, nextTick, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import StageAnnouncements from './stage-announcements.vue'

import { useAuthStore } from '../../../stores/auth'
import { sharedOnboardingSteps, useOnboardingStore } from '../../../stores/onboarding'
import { useStartupResourcesStore } from '../../../stores/startup-resources'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

const mockListAnnouncements = vi.hoisted(() => vi.fn())
const mockGetAnnouncementReads = vi.hoisted(() => vi.fn())
const mockMarkAnnouncementsRead = vi.hoisted(() => vi.fn())
const mockTrackAnnouncementViewed = vi.hoisted(() => vi.fn())
const mockTrackAnnouncementActionClicked = vi.hoisted(() => vi.fn())

vi.mock('@proj-airi/cloud-client', () => ({
  announcementServiceListAnnouncements: mockListAnnouncements,
  announcementReadServiceGetAnnouncementReads: mockGetAnnouncementReads,
  announcementReadServiceMarkAnnouncementsRead: mockMarkAnnouncementsRead,
}))

vi.mock('../../../libs/auth-fetch', () => ({
  authedFetch: vi.fn(),
}))

vi.mock('../../../libs/server', () => ({
  SERVER_URL: 'https://cloud.example.test',
  getCloudUrl: () => 'https://cloud.example.test',
}))

vi.mock('../../../composables/api', () => ({
  client: {
    api: {
      v1: {
        flux: {
          $get: vi.fn().mockResolvedValue({ ok: false }),
        },
      },
    },
  },
}))

vi.mock('../../../composables/use-analytics', () => ({
  useAnalytics: () => ({
    trackAnnouncementViewed: mockTrackAnnouncementViewed,
    trackAnnouncementActionClicked: mockTrackAnnouncementActionClicked,
  }),
}))

vi.mock('../../../libs/providers/providers/sherpaw/model-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../../../libs/providers/providers/sherpaw/model-assets')>(),
  isSherpawModelBundled: vi.fn(() => false),
}))

function createAnnouncement(overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === 'string' ? overrides.id : 'ann-1'
  return {
    id,
    locale: 'en',
    layout: 'portrait',
    autoOpen: true,
    title: `Announcement ${id}`,
    body: 'Important update.',
    coverUrl: '',
    actionLabel: '',
    actionUrl: '',
    startsAt: '2026-01-01T00:00:00Z',
    endsAt: '',
    ...overrides,
  }
}

function mountStageAnnouncements(options: {
  pinia?: ReturnType<typeof createPinia>
  presentation?: 'modal' | 'drawer'
} = {}) {
  const pinia = options.pinia ?? createPinia()
  setActivePinia(pinia)
  const open = ref(false)
  const latestState = ref<{ count: number, hasUnread: boolean }>({ count: 0, hasUnread: false })

  const Wrapper = defineComponent({
    setup() {
      return () => h(StageAnnouncements, {
        'client': 'web',
        'presentation': options.presentation ?? 'modal',
        'hideTrigger': true,
        'open': open.value,
        'onUpdate:open': (value: boolean) => {
          open.value = value
        },
        'onStateChange': (state: { count: number, hasUnread: boolean }) => {
          latestState.value = state
        },
      })
    },
  })

  const screen = render(Wrapper, {
    global: {
      plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })],
    },
  })

  return {
    screen,
    pinia,
    open,
    latestState,
    auth: useAuthStore(pinia),
    onboarding: useOnboardingStore(pinia),
    startup: useStartupResourcesStore(pinia),
  }
}

beforeEach(() => {
  localStorage.clear()
  mockListAnnouncements.mockReset()
  mockGetAnnouncementReads.mockReset()
  mockMarkAnnouncementsRead.mockReset()
  mockTrackAnnouncementViewed.mockReset()
  mockTrackAnnouncementActionClicked.mockReset()
  mockMarkAnnouncementsRead.mockResolvedValue({ data: {} })
  mockGetAnnouncementReads.mockResolvedValue({ data: { announcementIds: [] } })
  mockListAnnouncements.mockResolvedValue({
    data: {
      announcements: [createAnnouncement({ id: 'ann-auto', autoOpen: true })],
    },
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('stage announcements auto-open gating', () => {
  it('waits until the startup overlay finishes before auto-opening or marking read', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const onboarding = useOnboardingStore(pinia)
    await onboarding.recordSteps(sharedOnboardingSteps, 'done')
    const startup = useStartupResourcesStore(pinia)
    startup.register(['auth'])

    const { open, latestState } = mountStageAnnouncements({ pinia, presentation: 'modal' })

    await vi.waitFor(() => {
      expect(latestState.value).toEqual({ count: 1, hasUnread: true })
    })
    expect(open.value).toBe(false)
    expect(mockTrackAnnouncementViewed).not.toHaveBeenCalled()

    // Marking startup resources ready is not enough while StartupOverlay is still dismissing.
    startup.start('auth')
    startup.complete('auth')
    await nextTick()
    expect(startup.ready).toBe(true)
    expect(startup.covering).toBe(true)
    expect(open.value).toBe(false)
    expect(mockTrackAnnouncementViewed).not.toHaveBeenCalled()

    startup.finish()
    await vi.waitFor(() => {
      expect(open.value).toBe(true)
    })
    expect(mockTrackAnnouncementViewed).toHaveBeenCalledWith({
      announcement_id: 'ann-auto',
      client: 'web',
      surface: 'modal',
      trigger: 'auto',
    })
  })

  it.each(['modal', 'drawer'] as const)('defers %s auto-open during onboarding and opens after onboarding completes', async (presentation) => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const startup = useStartupResourcesStore(pinia)
    startup.register(['auth'])

    const { open, latestState, onboarding } = mountStageAnnouncements({ pinia, presentation })

    await vi.waitFor(() => {
      expect(latestState.value).toEqual({ count: 1, hasUnread: true })
    })
    expect(onboarding.needsOnboarding).toBe(true)
    expect(open.value).toBe(false)

    // Hand off from StartupOverlay to OnboardingDialog in the same synchronous turn, matching App.vue.
    onboarding.showingSetup = true
    startup.finish()
    await nextTick()
    expect(open.value).toBe(false)
    expect(mockTrackAnnouncementViewed).not.toHaveBeenCalled()

    await onboarding.recordSteps(sharedOnboardingSteps, 'done')
    onboarding.showingSetup = false

    await vi.waitFor(() => {
      expect(open.value).toBe(true)
    })
    expect(mockTrackAnnouncementViewed).toHaveBeenCalledWith({
      announcement_id: 'ann-auto',
      client: 'web',
      surface: presentation,
      trigger: 'auto',
    })
  })

  it('filters already-read announcements after signing in during onboarding', async () => {
    const readsDeferred = Promise.withResolvers<{ data: { announcementIds: string[] } }>()
    mockGetAnnouncementReads.mockReturnValueOnce(readsDeferred.promise)

    const { open, latestState, auth, onboarding } = mountStageAnnouncements({ presentation: 'modal' })
    onboarding.showingSetup = true

    await vi.waitFor(() => {
      expect(latestState.value).toEqual({ count: 1, hasUnread: true })
    })
    expect(open.value).toBe(false)

    // Sign in as a returning account and close onboarding while Cloud read history is still loading.
    auth.token = 'token-1'
    auth.user = { id: 'user-1' } as User
    auth.session = { id: 'session-1' } as Session
    await nextTick()
    await onboarding.closeAfterAuthentication()
    await nextTick()

    expect(onboarding.needsOnboarding).toBe(false)
    expect(onboarding.showingSetup).toBe(false)
    expect(open.value).toBe(false)

    readsDeferred.resolve({ data: { announcementIds: ['ann-auto'] } })
    await nextTick()
    await vi.waitFor(() => {
      expect(latestState.value).toEqual({ count: 1, hasUnread: false })
    })
    expect(open.value).toBe(false)
    expect(mockTrackAnnouncementViewed).not.toHaveBeenCalled()
  })
})
