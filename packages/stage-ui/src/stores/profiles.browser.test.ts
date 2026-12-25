import {
  getBootLocalProfile,
  registerProfileReloadHandler,
  resetClientStorageForTesting,
} from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from './auth'
import { resolveCloudOwnerId } from './display-model-cloud'
import { useProfilesStore } from './profiles'
import { useProviderConfigStore } from './providers/config'
import { useSyncPreferencesStore } from './sync-preferences'

describe('useProfilesStore cross-account isolation', () => {
  let pinia: ReturnType<typeof createPinia>
  let reloadSpy: ReturnType<typeof vi.fn<() => void>>

  beforeEach(async () => {
    localStorage.clear()
    await resetClientStorageForTesting()
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))))

    pinia = createPinia()
    setActivePinia(pinia)
    reloadSpy = vi.fn<() => void>()
    registerProfileReloadHandler(reloadSpy)
  })

  afterEach(async () => {
    registerProfileReloadHandler(null)
    disposePinia(pinia)
    vi.unstubAllGlobals()
    localStorage.clear()
    await resetClientStorageForTesting()
  })

  it('binds unbound profile on first sign-in and switches with reload when a different account signs in', async () => {
    const auth = useAuthStore(pinia)
    const profiles = useProfilesStore(pinia)
    const initialProfileId = profiles.bootProfileId

    expect(initialProfileId).toMatch(/^[0-9a-z]{12}$/)
    expect(profiles.activeProfile.boundAccountId).toBeNull()

    auth.$patch({
      user: { id: 'account-a', name: 'Alice', email: 'alice@example.test', emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) },
      session: { id: 'sess-a', userId: 'account-a', token: 'tok-a', expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(0), updatedAt: new Date(0) },
      token: 'tok-a',
    })

    const matchedA = await profiles.reconcileSignedInAccount({ accountId: 'account-a', displayName: 'Alice' })
    expect(matchedA).toBe(true)
    expect(reloadSpy).not.toHaveBeenCalled()
    expect(getBootLocalProfile().boundAccountId).toBe('account-a')
    expect(profiles.canSyncAccount('account-a')).toBe(true)
    expect(resolveCloudOwnerId(pinia)).toBeUndefined()
    const preferences = useSyncPreferencesStore(pinia)
    preferences.setEnabled('characters', true)
    preferences.setEnabled('settings', true)
    expect(resolveCloudOwnerId(pinia)).toBe('account-a')

    // Sign out pauses sync without changing the profile binding or triggering a reload.
    auth.$patch({ user: null, session: null, token: null })
    expect(profiles.canSyncAccount('account-a')).toBe(true)
    expect(resolveCloudOwnerId(pinia)).toBeUndefined()

    // Signing into Account B immediately blocks sync on Account A's boot profile and requests reload.
    auth.$patch({
      user: { id: 'account-b', name: 'Bob', email: 'bob@example.test', emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) },
      session: { id: 'sess-b', userId: 'account-b', token: 'tok-b', expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(0), updatedAt: new Date(0) },
      token: 'tok-b',
    })

    expect(profiles.canSyncAccount('account-b')).toBe(false)
    expect(resolveCloudOwnerId(pinia)).toBeUndefined()

    const matchedB = await profiles.reconcileSignedInAccount({ accountId: 'account-b', displayName: 'Bob' })
    expect(matchedB).toBe(false)
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(profiles.isStale).toBe(true)
    expect(profiles.storedActiveProfileId).not.toBe(initialProfileId)
    expect(profiles.profiles).toHaveLength(2)

    // Provider sync must remain blocked while this window is stale for Account B.
    const providerConfig = useProviderConfigStore(pinia)
    expect(providerConfig.replicaSyncState).toEqual({})
  })
})
