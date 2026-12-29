import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'

import { CHAT_MIGRATION_FLAG, CLOUD_ANNOUNCEMENTS_FLAG, CONVERSATION_COMPACT_FLAG, registerFeatureFlagClientVersionProvider } from '../libs/feature-flags'
import { useFeatureFlagsStore } from './feature-flags'

const envState = vi.hoisted(() => ({
  desktop: false,
  capacitor: false,
  buildVersion: '0.0.0',
}))

const cloudFetchMock = vi.hoisted(() => vi.fn())
const registerAnalyticsFeatureFlagsMock = vi.hoisted(() => vi.fn())
const authState = vi.hoisted(() => ({
  sessionVersion: 0,
  user: null as { id: string } | null,
  hasCredentials: false,
}))

vi.mock('@proj-airi/stage-shared', () => ({
  isStageTamagotchi: () => envState.desktop,
  isStageCapacitor: () => envState.capacitor,
}))

vi.mock('@proj-airi/stage-shared/composables', () => ({
  useLocalStorageManualReset: <T>(_key: string, initialValue: T) => ref(initialValue),
}))

vi.mock('../composables/use-build-info', () => ({
  useBuildInfo: () => ({
    version: envState.buildVersion,
    commit: 'abc1234',
    branch: 'main',
    builtOn: '2026-12-15T00:00:00.000Z',
  }),
}))

vi.mock('../composables/cloud', () => ({
  useCloudFetch: () => cloudFetchMock,
}))

const reactiveAuth = reactive(authState)

vi.mock('../libs/product-signals/client', () => ({
  registerAnalyticsFeatureFlags: registerAnalyticsFeatureFlagsMock,
}))

vi.mock('./auth', () => ({
  useAuthStore: () => reactiveAuth,
}))

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++)
    await Promise.resolve()
}

let activePinia: ReturnType<typeof createPinia> | undefined

function mountPinia() {
  activePinia?._e.stop()
  activePinia = createPinia()
  setActivePinia(activePinia)
}

describe('useFeatureFlagsStore client version reporting', () => {
  beforeEach(() => {
    mountPinia()
    envState.desktop = false
    envState.capacitor = false
    envState.buildVersion = '0.0.0'
    authState.sessionVersion = 0
    authState.user = null
    authState.hasCredentials = false
    reactiveAuth.sessionVersion = 0
    reactiveAuth.user = null
    reactiveAuth.hasCredentials = false
    registerFeatureFlagClientVersionProvider(null)
    registerAnalyticsFeatureFlagsMock.mockReset()
    cloudFetchMock.mockReset()
    cloudFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ flags: [{ key: CLOUD_ANNOUNCEMENTS_FLAG.key, mode: 'cloud-controlled', source: 'global' }] }),
    })
  })

  afterEach(() => {
    activePinia?._e.stop()
    activePinia = undefined
    registerFeatureFlagClientVersionProvider(null)
  })

  it('sends client=web without clientVersion on web builds', async () => {
    envState.buildVersion = '0.16.0 (abc1234)'
    const store = useFeatureFlagsStore()
    await flushMicrotasks()

    expect(cloudFetchMock).toHaveBeenCalledWith(
      '/v1/feature-flags?client=web',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(store.isEnabled(CLOUD_ANNOUNCEMENTS_FLAG.key)).toBe(true)
  })

  it('waits for the registered desktop version provider before fetching', async () => {
    envState.desktop = true
    envState.buildVersion = '0.15.0'
    let resolveVersion!: (value: string) => void
    registerFeatureFlagClientVersionProvider(() => new Promise<string>((resolve) => {
      resolveVersion = resolve
    }))

    useFeatureFlagsStore()
    await flushMicrotasks()
    expect(cloudFetchMock).not.toHaveBeenCalled()

    resolveVersion('v0.16.2')
    await flushMicrotasks()
    expect(cloudFetchMock).toHaveBeenCalledTimes(1)
    expect(cloudFetchMock).toHaveBeenCalledWith(
      '/v1/feature-flags?client=desktop&clientVersion=0.16.2',
      expect.any(Object),
    )
  })

  it('reports Capacitor app version on mobile and falls back to buildInfo when provider fails', async () => {
    envState.capacitor = true
    envState.buildVersion = '0.16.1'
    registerFeatureFlagClientVersionProvider(async () => '0.16.3-beta.1')

    useFeatureFlagsStore()
    await flushMicrotasks()
    expect(cloudFetchMock).toHaveBeenCalledWith(
      '/v1/feature-flags?client=mobile&clientVersion=0.16.3-beta.1',
      expect.any(Object),
    )

    cloudFetchMock.mockClear()
    mountPinia()
    registerFeatureFlagClientVersionProvider(async () => {
      throw new Error('native bridge unavailable')
    })

    useFeatureFlagsStore()
    await flushMicrotasks()
    expect(cloudFetchMock).toHaveBeenCalledWith(
      '/v1/feature-flags?client=mobile&clientVersion=0.16.1',
      expect.any(Object),
    )
  })

  it('omits clientVersion when desktop dev builds only have 0.0.0', async () => {
    envState.desktop = true
    envState.buildVersion = '0.0.0'
    registerFeatureFlagClientVersionProvider(async () => '0.0.0')

    useFeatureFlagsStore()
    await flushMicrotasks()
    expect(cloudFetchMock).toHaveBeenCalledWith(
      '/v1/feature-flags?client=desktop',
      expect.any(Object),
    )
  })
})

describe('useFeatureFlagsStore PostHog super property synchronization', () => {
  beforeEach(() => {
    mountPinia()
    envState.desktop = false
    envState.capacitor = false
    envState.buildVersion = '0.16.2'
    reactiveAuth.sessionVersion = 0
    reactiveAuth.user = { id: 'user-1' }
    reactiveAuth.hasCredentials = true
    registerFeatureFlagClientVersionProvider(null)
    registerAnalyticsFeatureFlagsMock.mockReset()
    cloudFetchMock.mockReset()
  })

  afterEach(() => {
    activePinia?._e.stop()
    activePinia = undefined
    registerFeatureFlagClientVersionProvider(null)
  })

  it('registers resolved active flags as super properties and updates when preferences or sessions change', async () => {
    cloudFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        flags: [
          { key: CLOUD_ANNOUNCEMENTS_FLAG.key, mode: 'cloud-controlled', source: 'global' },
          { key: CHAT_MIGRATION_FLAG.key, mode: 'cloud-opt-in', source: 'account' },
          { key: 'daily-checkin', mode: 'cloud-controlled', source: 'account' },
        ],
      }),
    })

    const store = useFeatureFlagsStore()
    // Before policy resolution completes, super property is cleared rather than publishing an empty snapshot.
    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenCalledWith(null)

    await flushMicrotasks()
    // Conversation Compact is a local experiment that starts on.
    expect(store.activeFeatureFlags).toEqual(['cloud-announcements', 'conversation-compact', 'daily-checkin'])
    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenLastCalledWith(['cloud-announcements', 'conversation-compact', 'daily-checkin'])

    // Enabling an opt-in cloud flag and toggling a local experiment update the registered super property.
    store.setPreference(CHAT_MIGRATION_FLAG.key, true)
    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenLastCalledWith(['chat-migration', 'cloud-announcements', 'conversation-compact', 'daily-checkin'])

    store.setPreference(CONVERSATION_COMPACT_FLAG.key, false)
    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenLastCalledWith(['chat-migration', 'cloud-announcements', 'daily-checkin'])

    store.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenLastCalledWith(['chat-migration', 'cloud-announcements', 'conversation-compact', 'daily-checkin'])

    // Account logout clears the super property immediately, then publishes the next session's resolved flags.
    cloudFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ flags: [] }),
    })
    registerAnalyticsFeatureFlagsMock.mockClear()
    reactiveAuth.user = null
    reactiveAuth.hasCredentials = false
    reactiveAuth.sessionVersion = 1

    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenCalledWith(null)
    await flushMicrotasks()
    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenLastCalledWith(['conversation-compact'])
  })

  it('keeps the super property cleared when policy loading fails', async () => {
    cloudFetchMock.mockResolvedValueOnce({ ok: false, status: 503 })

    useFeatureFlagsStore()
    await flushMicrotasks()

    expect(registerAnalyticsFeatureFlagsMock).toHaveBeenLastCalledWith(null)
  })
})
