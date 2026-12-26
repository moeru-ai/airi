import type { AnalyticsAdapter, AnalyticsAdapterOptions } from './client'

import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '../../stores/auth'
import { useSettingsAnalytics } from '../../stores/settings/analytics'
import { captureAnalyticsEvent, configureAnalyticsAdapter, connectAnalytics } from './index'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function signIn(authStore: ReturnType<typeof useAuthStore>, userId: string): void {
  authStore.$patch({
    user: { id: userId, name: 'AIRI User', email: 'user@example.com', emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) },
    session: { id: `session-${userId}`, userId, token: 'session-token', expiresAt: new Date(0), createdAt: new Date(0), updatedAt: new Date(0) },
  })
}

describe('analytics lifecycle', () => {
  // The module keeps one lifecycle for the runtime, so one test follows it from start to logout.
  it('sends startup events under the restored account, then follows account changes', async () => {
    // A dev build sends no product events. Act as a release build.
    vi.stubEnv('DEV', false)
    // A signed-in auth store reads the Flux balance. Answer it here, so the network gets no request.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ flux: 0 }))
    setActivePinia(createPinia())
    const calls: string[] = []
    const adapter: AnalyticsAdapter = {
      capture: vi.fn((name: string) => {
        calls.push(`capture:${name}`)
        return true
      }),
      getIdentityHeaders: vi.fn(() => null),
      identify: vi.fn((userId: string) => {
        calls.push(`identify:${userId}`)
      }),
      registerBuildInfo: vi.fn(),
      registerFeatureFlags: vi.fn(),
      resetIdentity: vi.fn(() => {
        calls.push('reset')
      }),
      setCaptureEnabled: vi.fn(enabled => enabled),
    }
    const loader = vi.fn(async (_options: AnalyticsAdapterOptions) => adapter)
    configureAnalyticsAdapter(loader)
    const authStore = useAuthStore()
    useSettingsAnalytics().analyticsEnabled = true
    signIn(authStore, 'alice')

    connectAnalytics()
    expect(captureAnalyticsEvent('app_loaded', {})).toBe(true)

    await vi.waitFor(() => expect(calls).toContain('capture:app_loaded'))
    expect(loader).toHaveBeenCalledWith({ enabled: true, userId: 'alice' })
    expect(calls).toEqual(['capture:app_loaded'])

    // A sign-in that replaces the account starts a new analytics device for the new account.
    signIn(authStore, 'bob')
    expect(calls.slice(1)).toEqual(['reset', 'identify:bob'])

    authStore.$patch({ user: null, session: null })
    expect(calls.slice(3)).toEqual(['reset'])
  })
})
