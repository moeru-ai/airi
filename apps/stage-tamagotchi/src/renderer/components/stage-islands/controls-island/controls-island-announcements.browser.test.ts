import type { AnnouncementContent } from '@proj-airi/stage-ui/composables/announcements'

import en from '@proj-airi/i18n/locales/en'

import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { sharedOnboardingSteps, useOnboardingStore } from '@proj-airi/stage-ui/stores/onboarding'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { computed, nextTick, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import ControlsIsland from './index.vue'

import { controlsIslandPlacementKey } from './use-controls-island-placement'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

const mockOpenAnnouncementsWindow = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const mockMarkAutoOpenDismissed = vi.hoisted(() => vi.fn())
const mockAnnouncements = vi.hoisted(() => ({ value: [] as AnnouncementContent[] }))
const mockDismissedIds = vi.hoisted(() => ({ value: [] as string[] }))

vi.mock('@proj-airi/electron-vueuse', async () => {
  const { electronOpenAnnouncements } = await import('../../../../shared/eventa')
  return {
    useElectronEventaContext: () => ref({ on: vi.fn(() => vi.fn()), emit: vi.fn() }),
    useElectronEventaInvoke: (event: unknown) => event === electronOpenAnnouncements
      ? mockOpenAnnouncementsWindow
      : vi.fn().mockResolvedValue(false),
    useElectronMouseInElement: () => ({ isOutside: ref(false) }),
  }
})

vi.mock('@moeru/eventa', async importOriginal => ({
  ...await importOriginal<typeof import('@moeru/eventa')>(),
  defineInvoke: () => vi.fn(),
}))

vi.mock('@proj-airi/stage-ui/composables/api', () => ({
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

vi.mock('@proj-airi/stage-ui/libs/providers/providers/sherpaw/model-assets', async importOriginal => ({
  ...await importOriginal<typeof import('@proj-airi/stage-ui/libs/providers/providers/sherpaw/model-assets')>(),
  isSherpawModelBundled: vi.fn(() => false),
}))

vi.mock('../../../composables/use-desktop-announcements', () => ({
  useDesktopAnnouncements: () => {
    const announcements = ref<AnnouncementContent[]>(mockAnnouncements.value)
    const dismissed = ref<string[]>(mockDismissedIds.value)
    const nextAutoOpenAnnouncement = computed(() => announcements.value.find(item =>
      item.autoOpen && !dismissed.value.includes(item.id),
    ))
    return {
      enabled: computed(() => true),
      announcements,
      loading: computed(() => false),
      failed: computed(() => false),
      refresh: vi.fn(),
      unreadIds: computed(() => new Set(announcements.value.map(item => item.id))),
      hasUnread: computed(() => announcements.value.length > 0),
      nextAutoOpenAnnouncement,
      markSeen: vi.fn(),
      markAutoOpenDismissed: (ids: string[]) => {
        mockMarkAutoOpenDismissed(ids)
        dismissed.value = [...dismissed.value, ...ids]
      },
    }
  },
}))

const autoOpenAnnouncement: AnnouncementContent = {
  id: 'desktop-ann-1',
  locale: 'en',
  layout: 'landscape',
  autoOpen: true,
  title: 'Desktop Release',
  body: 'New desktop release available.',
  coverUrl: '',
  actionLabel: '',
  actionUrl: '',
  startsAt: '2026-01-01T00:00:00Z',
  endsAt: '',
}

function mountControlsIsland(pinia = createPinia()) {
  setActivePinia(pinia)
  const dock = ref('bottom-right' as const)
  const screen = render(ControlsIsland, {
    global: {
      provide: {
        [controlsIslandPlacementKey as symbol]: {
          dock,
          isTop: computed(() => false),
          isLeft: computed(() => false),
          motionPhase: ref('idle'),
        },
      },
      plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })],
      directives: { 'track-button': {} },
      stubs: { transition: true },
    },
  })

  return {
    screen,
    auth: useAuthStore(pinia),
    onboarding: useOnboardingStore(pinia),
  }
}

beforeEach(() => {
  localStorage.clear()
  mockOpenAnnouncementsWindow.mockClear()
  mockMarkAutoOpenDismissed.mockClear()
  mockAnnouncements.value = [autoOpenAnnouncement]
  mockDismissedIds.value = []
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('controls Island desktop announcement auto-open gating', () => {
  it('defers auto-opening while onboarding is pending and opens once onboarding finishes', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const auth = useAuthStore(pinia)
    auth.sessionRestored = true

    const { onboarding } = mountControlsIsland(pinia)
    await nextTick()

    expect(onboarding.needsOnboarding).toBe(true)
    expect(mockOpenAnnouncementsWindow).not.toHaveBeenCalled()
    expect(mockMarkAutoOpenDismissed).not.toHaveBeenCalled()

    await onboarding.recordSteps(sharedOnboardingSteps, 'done')

    await vi.waitFor(() => {
      expect(mockOpenAnnouncementsWindow).toHaveBeenCalledWith({ announcementId: 'desktop-ann-1' })
    })
    expect(mockOpenAnnouncementsWindow).toHaveBeenCalledTimes(1)
    expect(mockMarkAutoOpenDismissed).toHaveBeenCalledWith(['desktop-ann-1'])
  })

  it('defers auto-opening until startup auth session restore finishes', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const onboarding = useOnboardingStore(pinia)
    await onboarding.recordSteps(sharedOnboardingSteps, 'done')

    const { auth } = mountControlsIsland(pinia)
    await nextTick()

    expect(auth.sessionRestored).toBe(false)
    expect(mockOpenAnnouncementsWindow).not.toHaveBeenCalled()
    expect(mockMarkAutoOpenDismissed).not.toHaveBeenCalled()

    auth.sessionRestored = true

    await vi.waitFor(() => {
      expect(mockOpenAnnouncementsWindow).toHaveBeenCalledWith({ announcementId: 'desktop-ann-1' })
    })
    expect(mockMarkAutoOpenDismissed).toHaveBeenCalledWith(['desktop-ann-1'])
  })

  it('defers auto-opening while onboarding setup is explicitly shown', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const auth = useAuthStore(pinia)
    auth.sessionRestored = true
    const onboarding = useOnboardingStore(pinia)
    await onboarding.recordSteps(sharedOnboardingSteps, 'done')
    onboarding.forceShowSetup()

    mountControlsIsland(pinia)
    await nextTick()

    expect(mockOpenAnnouncementsWindow).not.toHaveBeenCalled()
    expect(mockMarkAutoOpenDismissed).not.toHaveBeenCalled()

    onboarding.showingSetup = false

    await vi.waitFor(() => {
      expect(mockOpenAnnouncementsWindow).toHaveBeenCalledWith({ announcementId: 'desktop-ann-1' })
    })
  })
})
