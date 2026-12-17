import type { LocalProfile, ProfileReconcileResult } from '@proj-airi/stage-shared/storage'

import {
  createLocalProfile,
  deleteLocalProfile,
  getBootLocalProfile,
  getBootProfileId,
  getLocalProfileByAccountId,
  getStoredActiveProfileId,
  isActiveProfileStale,
  listLocalProfiles,
  onProfilesExternalChange,
  reconcileAccountProfile,
  renameLocalProfile,
  resetAllLocalProfiles,
  setActiveLocalProfile,
  triggerProfileReload,
} from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { useAuthStore } from './auth'

const PROFILE_RECONCILE_LOCK_NAME = 'airi:local-profiles:reconcile'

async function withProfileReconcileLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator & {
    locks?: { request: <R>(name: string, fn: () => Promise<R>) => Promise<R> }
  } | undefined)?.locks
  if (locks && typeof locks.request === 'function')
    return await locks.request(PROFILE_RECONCILE_LOCK_NAME, task)
  return await task()
}

export const useProfilesStore = defineStore('profiles', () => {
  const authStore = useAuthStore()

  const profiles = ref<LocalProfile[]>(listLocalProfiles())
  const storedActiveProfileId = ref<string>(getStoredActiveProfileId())
  const switching = ref(false)

  const bootProfileId = computed(() => getBootProfileId())
  const activeProfile = computed<LocalProfile>(() =>
    profiles.value.find(profile => profile.id === bootProfileId.value) ?? getBootLocalProfile(),
  )
  const isStale = computed(() => storedActiveProfileId.value !== bootProfileId.value || isActiveProfileStale())

  let pendingReconcile: Promise<boolean> | null = null
  let pendingReconcileAccountId: string | null = null
  let disposed = false

  function refreshFromRuntime(): void {
    profiles.value = listLocalProfiles()
    storedActiveProfileId.value = getStoredActiveProfileId()
  }

  const unsubscribeExternal = onProfilesExternalChange(() => {
    refreshFromRuntime()
  })
  onScopeDispose(() => {
    disposed = true
    unsubscribeExternal()
  })

  /**
   * Returns whether this window's boot profile is allowed to run cloud sync for `accountId`.
   * Blocks sync immediately whenever another window switched profiles, or the boot profile
   * is bound to a different account, or another profile already owns `accountId`.
   */
  function canSyncAccount(accountId: string | null | undefined): boolean {
    if (!accountId || accountId === 'local')
      return false
    if (switching.value || isActiveProfileStale())
      return false

    const bootProfile = getBootLocalProfile()
    if (bootProfile.boundAccountId === accountId)
      return true
    if (bootProfile.boundAccountId !== null)
      return false

    const existingOwner = getLocalProfileByAccountId(accountId)
    return !existingOwner || existingOwner.id === bootProfile.id
  }

  async function reconcileSignedInAccount(options?: {
    accountId?: string
    displayName?: string
  }): Promise<boolean> {
    const accountId = options?.accountId ?? (authStore.isAuthenticated && authStore.isSessionVerified ? authStore.userId : null)
    if (!accountId || accountId === 'local')
      return false

    if (pendingReconcile && pendingReconcileAccountId === accountId)
      return await pendingReconcile

    const displayName = options?.displayName ?? (authStore.user?.name || authStore.user?.email || undefined)
    const expectedBootProfileId = getBootProfileId()
    pendingReconcileAccountId = accountId
    const run = withProfileReconcileLock(async () => {
      if (disposed || getBootProfileId() !== expectedBootProfileId)
        return false

      const result: ProfileReconcileResult = await reconcileAccountProfile({ accountId, displayName })
      if (disposed || getBootProfileId() !== expectedBootProfileId)
        return false
      refreshFromRuntime()

      if (result.outcome === 'switched') {
        switching.value = true
        await triggerProfileReload()
        return false
      }
      return true
    }).finally(() => {
      if (pendingReconcile === run) {
        pendingReconcile = null
        pendingReconcileAccountId = null
      }
    })

    pendingReconcile = run
    return await run
  }

  /**
   * Sync gate called by every cloud-syncing store before reading or mutating cloud resources.
   * Ensures the verified account matches this window's boot profile (binding an unbound profile
   * on first sign-in, or blocking sync and reloading into the target profile on account mismatch).
   */
  async function ensureAccountProfile(accountId: string | null | undefined, displayName?: string): Promise<boolean> {
    if (!accountId || accountId === 'local')
      return false
    if (switching.value)
      return false

    const bootProfile = getBootLocalProfile()
    if (!isActiveProfileStale() && bootProfile.boundAccountId === accountId)
      return true

    return await reconcileSignedInAccount({ accountId, displayName })
  }

  async function switchProfile(profileId: string): Promise<boolean> {
    if (!profileId || profileId === bootProfileId.value)
      return false
    const updated = await setActiveLocalProfile(profileId)
    if (!updated)
      return false
    refreshFromRuntime()
    switching.value = true
    await triggerProfileReload()
    return true
  }

  async function createProfile(options: { name?: string, switchAfterCreate?: boolean } = {}): Promise<LocalProfile> {
    const created = await createLocalProfile({ name: options.name, boundAccountId: null })
    refreshFromRuntime()
    if (options.switchAfterCreate)
      await switchProfile(created.id)
    return created
  }

  async function renameProfile(profileId: string, name: string): Promise<LocalProfile | undefined> {
    const updated = await renameLocalProfile(profileId, name)
    refreshFromRuntime()
    return updated
  }

  async function deleteProfile(profileId: string): Promise<boolean> {
    const removed = await deleteLocalProfile(profileId)
    refreshFromRuntime()
    return removed
  }

  async function resetAllProfiles(): Promise<LocalProfile> {
    const fresh = await resetAllLocalProfiles()
    switching.value = false
    refreshFromRuntime()
    return fresh
  }

  watch(
    () => [authStore.isAuthenticated, authStore.isSessionVerified, authStore.userId] as const,
    ([authenticated, verified, userId]) => {
      if (!authenticated || !verified || !userId || userId === 'local')
        return
      void reconcileSignedInAccount({ accountId: userId })
    },
    { immediate: true },
  )

  return {
    profiles,
    bootProfileId,
    storedActiveProfileId,
    activeProfile,
    switching,
    isStale,
    refreshFromRuntime,
    canSyncAccount,
    reconcileSignedInAccount,
    ensureAccountProfile,
    switchProfile,
    createProfile,
    renameProfile,
    deleteProfile,
    resetAllProfiles,
  }
})
