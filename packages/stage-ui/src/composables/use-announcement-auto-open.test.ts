import type { Session, User } from 'better-auth'

import type { AnnouncementContent } from './announcements'

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import { useAuthStore } from '../stores/auth'
import { sharedOnboardingSteps, useOnboardingStore } from '../stores/onboarding'
import { useStartupResourcesStore } from '../stores/startup-resources'
import { useAnnouncementReadState } from './announcements'
import { useAnnouncementAutoOpen } from './use-announcement-auto-open'

const mockGetAnnouncementReads = vi.hoisted(() => vi.fn())
const mockMarkAnnouncementsRead = vi.hoisted(() => vi.fn())

vi.mock('@proj-airi/cloud-client', async importOriginal => ({
  ...await importOriginal<typeof import('@proj-airi/cloud-client')>(),
  announcementReadServiceGetAnnouncementReads: mockGetAnnouncementReads,
  announcementReadServiceMarkAnnouncementsRead: mockMarkAnnouncementsRead,
}))

vi.mock('../composables/api', () => ({
  client: {
    api: {
      v1: {
        flux: {
          $get: vi.fn().mockResolvedValue({ ok: false }),
        },
        providers: {
          '$get': vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => [] }),
          ':id': {
            $put: vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }),
            $delete: vi.fn().mockResolvedValue({ ok: false, status: 503 }),
          },
        },
      },
    },
  },
}))

vi.mock('../libs/auth-fetch', () => ({
  authedFetch: vi.fn(),
}))

vi.mock('../libs/server', async importOriginal => ({
  ...await importOriginal<typeof import('../libs/server')>(),
  getCloudUrl: () => 'https://cloud.example.test',
}))

vi.mock('../libs/providers/providers/sherpaw/model-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../libs/providers/providers/sherpaw/model-assets')>(),
  isSherpawModelBundled: vi.fn(() => false),
}))

function createAnnouncement(overrides: Partial<AnnouncementContent> = {}): AnnouncementContent {
  return {
    id: 'ann-auto',
    locale: 'en',
    layout: 'portrait',
    autoOpen: true,
    title: 'Update',
    body: 'New release notes.',
    coverUrl: '',
    actionLabel: '',
    actionUrl: '',
    startsAt: '2026-01-01T00:00:00Z',
    endsAt: '',
    ...overrides,
  }
}

describe('useAnnouncementAutoOpen', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGetAnnouncementReads.mockReset()
    mockMarkAnnouncementsRead.mockReset()
    mockGetAnnouncementReads.mockResolvedValue({ data: { announcementIds: [] } })
    mockMarkAnnouncementsRead.mockResolvedValue({ data: {} })
  })

  it('waits until the startup overlay finishes dismissing before opening', async () => {
    const onboarding = useOnboardingStore()
    await onboarding.recordSteps(sharedOnboardingSteps, 'done')
    const startup = useStartupResourcesStore()
    startup.register(['auth'])

    const opened: string[] = []
    const scope = effectScope()
    try {
      const gate = scope.run(() => useAnnouncementAutoOpen(
        () => 'ann-auto',
        (id) => {
          opened.push(id)
        },
      ))!

      expect(gate.suppressed.value).toBe(true)
      expect(opened).toEqual([])

      // Resource readiness alone does not clear StartupOverlay until `finish()` runs.
      startup.start('auth')
      startup.complete('auth')
      await nextTick()
      expect(startup.ready).toBe(true)
      expect(startup.covering).toBe(true)
      expect(opened).toEqual([])

      startup.finish()
      await nextTick()
      expect(gate.suppressed.value).toBe(false)
      expect(opened).toEqual(['ann-auto'])
    }
    finally {
      scope.stop()
    }
  })

  it('stays suppressed across the startup-to-onboarding handoff and opens after onboarding completes', async () => {
    const startup = useStartupResourcesStore()
    const onboarding = useOnboardingStore()
    startup.register(['auth'])

    const opened: string[] = []
    const scope = effectScope()
    try {
      scope.run(() => useAnnouncementAutoOpen(
        () => 'ann-auto',
        (id) => {
          opened.push(id)
        },
      ))

      expect(onboarding.needsOnboarding).toBe(true)
      expect(opened).toEqual([])

      // Mirror StartupOverlay emitting `finished` (opening onboarding) before calling `startup.finish()`.
      onboarding.showingSetup = true
      startup.finish()
      await nextTick()
      expect(opened).toEqual([])

      await onboarding.recordSteps(sharedOnboardingSteps, 'done')
      onboarding.showingSetup = false
      await nextTick()
      expect(opened).toEqual(['ann-auto'])
    }
    finally {
      scope.stop()
    }
  })

  it('filters already-read announcements after a returning account signs in during onboarding', async () => {
    const readsDeferred = Promise.withResolvers<{ data: { announcementIds: string[] } }>()
    mockGetAnnouncementReads.mockReturnValueOnce(readsDeferred.promise)

    const auth = useAuthStore()
    const onboarding = useOnboardingStore()
    onboarding.showingSetup = true
    const announcements = ref([
      createAnnouncement({ id: 'ann-read' }),
      createAnnouncement({ id: 'ann-unread' }),
    ])

    const opened: string[] = []
    const scope = effectScope()
    try {
      const readState = scope.run(() => {
        const state = useAnnouncementReadState(announcements, {
          signedIn: () => auth.isAuthenticated && auth.hasCredentials,
          accountId: () => auth.user?.id ?? '',
        })
        useAnnouncementAutoOpen(
          () => state.nextAutoOpenAnnouncement.value?.id,
          (id) => {
            opened.push(id)
            state.markSeen(id)
          },
        )
        return state
      })!

      await nextTick()
      expect(opened).toEqual([])
      expect(readState.seenIds.value).toEqual([])

      // Sign in as a returning user: token arrives before session lookup resolves,
      // then Cloud read history loads before auto-open can decide.
      auth.token = 'token-1'
      await nextTick()
      expect(opened).toEqual([])

      auth.user = { id: 'user-1' } as User
      auth.session = { id: 'session-1' } as Session
      await nextTick()
      await onboarding.closeAfterAuthentication()
      await nextTick()

      expect(onboarding.needsOnboarding).toBe(false)
      expect(onboarding.showingSetup).toBe(false)
      expect(opened).toEqual([])

      // Cloud reports `ann-read` as already seen, so only `ann-unread` auto-opens.
      readsDeferred.resolve({ data: { announcementIds: ['ann-read'] } })
      await vi.waitFor(() => {
        expect(opened).toEqual(['ann-unread'])
      })
    }
    finally {
      scope.stop()
    }
  })

  it('waits for session restore and onboarding completion when waitForSessionRestore is enabled', async () => {
    const auth = useAuthStore()
    const onboarding = useOnboardingStore()
    const announcements = ref([createAnnouncement({ id: 'desktop-ann-1' })])

    const opened: string[] = []
    const scope = effectScope()
    try {
      const readState = scope.run(() => {
        const state = useAnnouncementReadState(announcements, {
          signedIn: () => auth.isAuthenticated && auth.hasCredentials,
          accountId: () => auth.user?.id ?? '',
        })
        useAnnouncementAutoOpen(
          () => state.nextAutoOpenAnnouncement.value?.id,
          (id) => {
            state.markAutoOpenDismissed(announcements.value.filter(item => item.autoOpen).map(item => item.id))
            opened.push(id)
          },
          { waitForSessionRestore: true },
        )
        return state
      })!

      await nextTick()
      expect(auth.sessionRestored).toBe(false)
      expect(onboarding.needsOnboarding).toBe(true)
      expect(opened).toEqual([])
      expect(readState.dismissedAutoOpenIds.value).toEqual([])

      // Still blocked after session restore while onboarding is pending.
      auth.sessionRestored = true
      await nextTick()
      expect(opened).toEqual([])
      expect(readState.dismissedAutoOpenIds.value).toEqual([])

      await onboarding.recordSteps(sharedOnboardingSteps, 'done')
      await nextTick()
      expect(opened).toEqual(['desktop-ann-1'])
      expect(readState.dismissedAutoOpenIds.value).toEqual(['guest:desktop-ann-1'])
    }
    finally {
      scope.stop()
    }
  })

  it('stays suppressed when onboarding setup is explicitly reopened', async () => {
    const auth = useAuthStore()
    const onboarding = useOnboardingStore()
    await onboarding.recordSteps(sharedOnboardingSteps, 'done')
    onboarding.forceShowSetup()

    const opened: string[] = []
    const scope = effectScope()
    try {
      scope.run(() => useAnnouncementAutoOpen(
        () => 'desktop-ann-1',
        (id) => {
          opened.push(id)
        },
        { waitForSessionRestore: true },
      ))

      auth.sessionRestored = true
      await nextTick()
      expect(opened).toEqual([])

      onboarding.showingSetup = false
      await nextTick()
      expect(opened).toEqual(['desktop-ann-1'])
    }
    finally {
      scope.stop()
    }
  })

  it('respects caller-supplied suppression alongside startup and onboarding', async () => {
    const onboarding = useOnboardingStore()
    await onboarding.recordSteps(sharedOnboardingSteps, 'done')
    const menuOpen = ref(true)

    const opened: string[] = []
    const scope = effectScope()
    try {
      scope.run(() => useAnnouncementAutoOpen(
        () => 'ann-auto',
        (id) => {
          opened.push(id)
        },
        { suppress: menuOpen },
      ))

      await nextTick()
      expect(opened).toEqual([])

      menuOpen.value = false
      await nextTick()
      expect(opened).toEqual(['ann-auto'])
    }
    finally {
      scope.stop()
    }
  })
})
