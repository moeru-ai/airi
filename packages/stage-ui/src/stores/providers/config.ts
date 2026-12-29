import type { SettingEntrySync } from '@proj-airi/stage-shared/storage'
import type {} from 'pinia-plugin-synced'

import type { InferenceServiceProvider, ProviderValidationStatus } from '../../libs/providers/types'
import type { ProviderReplicaRow } from '../../services/inference-service-providers'
import type { ProviderSyncRow, ProviderSyncSnapshot } from './merge'

import { errorMessageFrom } from '@moeru/std'
import { ProviderConnectionSchema } from '@proj-airi/server-sdk-shared/v2'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { defineProfileSetting, settingsRuntime, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { useDebounceFn, useIntervalFn } from '@vueuse/core'
import { isEqual, isPlainObject } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia } from 'pinia'
import { safeParse } from 'valibot'
import { computed, onScopeDispose, shallowRef, toRaw, watch } from 'vue'

import { client } from '../../composables/api'
import { getDefinedProvider } from '../../libs/providers'
import { allowsProviderInstance } from '../../libs/providers/distribution'
import { inferenceServiceProvidersService as service } from '../../services/inference-service-providers'
import { useAuthStore } from '../auth'
import { useProfilesStore } from '../profiles'
import { useSyncPreferencesStore } from '../sync-preferences'
import { mergeProviderSync } from './merge'

const PROVIDERS_SETTING = 'providers.configured'

/**
 * Each provider connection is one sealed field of the `providers` setting group: its definition and its config. The
 * validation status stays on the device, and a provider that the sign-in configures never leaves it.
 * The field shape is `ProviderConnectionSchema` of `@proj-airi/server-sdk-shared`, which the routes of older clients also read.
 */
const providerEntries: SettingEntrySync = {
  toAccount(entry, id) {
    const provider = entry as Partial<StoredProvider> | undefined
    if (!provider?.definitionId || provider.configuredBy === 'authentication')
      return undefined
    return { id, definitionId: provider.definitionId, config: provider.config ?? {} }
  },
  fromAccount(value, id, current) {
    const connection = safeParse(ProviderConnectionSchema, value)
    // A connection that this client cannot read keeps the local entry.
    if (!connection.success || connection.output.id !== id)
      return current
    const local = current as StoredProvider | undefined
    const next: StoredProvider = {
      id,
      definitionId: connection.output.definitionId,
      config: connection.output.config,
      status: local?.status ?? 'unconfigured',
      configuredBy: 'user',
    }
    return next
  },
}

// The settings that this module reads and writes.
defineProfileSetting('providers', 'configured', { syncGroup: 'providers', secret: true, entries: providerEntries })
defineProfileSetting('providers', 'added', { syncGroup: 'providers' })
defineProfileSetting('providers', 'pending-deletes', { syncGroup: 'none' })
defineProfileSetting('providers', 'legacy-credentials', { syncGroup: 'none', secret: true })

const providerStorageOptions = {
  // pinia-plugin-synced is the only cross-window propagation channel for this
  // store. Listening to broadcast changes would feed replicated state back into
  // the leader as a new state proposal.
  listenToChanges: false,
} as const

const PUSH_DEBOUNCE_MS = 1000
/** Same idle interval as VS Code Settings Sync. */
/** How often a signed-in app syncs the provider configs with the cloud. The provider store checks the added providers after each sync. */
export const PULL_INTERVAL_MS = 5 * 60 * 1000

export type ProviderReplicaSyncState = 'synced' | 'pending' | 'not-uploaded'

const emptyReplicaSyncState: Record<string, ProviderReplicaSyncState> = Object.freeze({})

type StoredProvider = InferenceServiceProvider & {
  replicaUpdatedAt?: string
}

function isUserProvider(provider: InferenceServiceProvider) {
  return provider.configuredBy !== 'authentication'
}

/**
 * Local providers are the primary copy. Cloud is a replica: pull on login
 * and every five minutes while signed in, push after a debounce. Upsert only
 * configured rows. Do not upload status. Merge prefers a config that works
 * on this device, then replica time.
 */
export const useProviderConfigStore = defineStore('provider-config', () => {
  // The watcher below runs outside this setup, where the active Pinia can be another one.
  const pinia = getActivePinia()
  const authStore = useAuthStore()
  const profilesStore = useProfilesStore()
  const syncPreferences = useSyncPreferencesStore()
  /** The account sync runs in this window. See {@link attachAccountSync}. */
  const accountSyncAttached = shallowRef(false)
  /**
   * Providers sync only while an account is signed in, verified, matched to this window's profile,
   * and the settings sync switch is on. While off, changes stay dirty and deletions stay in `pendingDeletes`.
   *
   * While the account sync runs (see {@link attachAccountSync}), the providers are settings and this store sends
   * nothing itself.
   */
  function isSyncActive() {
    return !accountSyncAttached.value && canReachAccount()
  }
  /** The signed-in account of this profile takes the provider changes of this device. */
  function canReachAccount() {
    return !isCustomProvidersDisabled() && authStore.isAuthenticated
      && authStore.isSessionVerified
      && profilesStore.canSyncAccount(authStore.userId)
      && syncPreferences.isEnabled('settings')
  }
  const providers = useProfileSetting<Record<string, StoredProvider>>(PROVIDERS_SETTING, () => ({}), providerStorageOptions)
  const addedProviders = useProfileSetting<Record<string, boolean>>('providers.added', () => ({}), providerStorageOptions)
  const pendingDeletes = useProfileSetting<Record<string, string | null>>('providers.pending-deletes', () => ({}), providerStorageOptions)
  const legacyConfigs = useProfileSetting<Record<string, Record<string, unknown>>>('providers.legacy-credentials', () => ({}), providerStorageOptions)

  const lastLiveRemote = shallowRef<Record<string, ProviderReplicaRow>>({})
  let replicaMerged = false
  let syncInFlight: Promise<void> | undefined
  const afterSyncHooks: Array<() => void | Promise<void>> = []
  let remoteWorkingCheck: ((row: ProviderReplicaRow) => Promise<boolean>) | undefined

  // NOTICE:
  // `syncProviders` and `pushProviders` serve clients without the account sync, over the provider routes.
  // With it, the connections are sealed setting fields, see `providerEntries`.
  // Source: docs/ai/adr/2026-12-06-account-sync.md, "Provider connections are settings".
  // Removal condition: the `account-sync` flag is removed.

  function onAfterSync(hook: () => void | Promise<void>) {
    afterSyncHooks.push(hook)
    return () => {
      const index = afterSyncHooks.indexOf(hook)
      if (index >= 0)
        afterSyncHooks.splice(index, 1)
    }
  }

  function onRemoteWorking(check: (row: ProviderReplicaRow) => Promise<boolean>) {
    remoteWorkingCheck = check
  }

  // Import the previous provider configuration shape once. Provider ids remain
  // stable, so existing model selections keep pointing at the same provider.
  for (const [providerId, config] of Object.entries(legacyConfigs.value)) {
    if (providers.value[providerId])
      continue

    const definitionId = providerId.startsWith('vision-')
      ? providerId.slice('vision-'.length)
      : providerId
    const definition = getDefinedProvider(definitionId)
    if (!definition)
      continue

    providers.value[providerId] = {
      id: providerId,
      definitionId,
      config,
      status: 'unconfigured',
      configuredBy: definition.configuredBy ?? 'user',
    }
  }

  // Provider definitions own configuration lifecycle policy. Apply that
  // policy to persisted snapshots before module pages consume them. Providers
  // without an owner declaration remain user-configured.
  for (const provider of Object.values(providers.value)) {
    const configuredByDefinition = getDefinedProvider(provider.definitionId)?.configuredBy
    if (configuredByDefinition) {
      provider.configuredBy = configuredByDefinition
    }
    else if (!provider.configuredBy) {
      provider.configuredBy = 'user'
    }
  }

  // Uploaded fields only. status and replicaUpdatedAt stay local; a successful
  // push writes replicaUpdatedAt and must not look like a new local edit.
  function replicaBody(row: { definitionId: string, config: Record<string, unknown> }) {
    return { definitionId: row.definitionId, config: row.config }
  }

  function snapshotLocal(): ProviderSyncSnapshot {
    const live: Record<string, ProviderSyncRow> = {}
    for (const provider of Object.values(providers.value)) {
      if (!isUserProvider(provider))
        continue
      live[provider.id] = {
        id: provider.id,
        ...replicaBody(provider),
        replicaUpdatedAt: provider.replicaUpdatedAt,
      }
    }
    return {
      live,
      pendingDeletes: { ...pendingDeletes.value },
    }
  }

  function indexAcceptedReplica(merged: ProviderSyncSnapshot, remote: ProviderReplicaRow[]) {
    const remoteLiveIds = new Set(remote.filter(row => !row.deletedAt).map(row => row.id))
    const next: Record<string, ProviderReplicaRow> = {}
    for (const row of Object.values(merged.live)) {
      if (!remoteLiveIds.has(row.id))
        continue
      next[row.id] = {
        id: row.id,
        definitionId: row.definitionId,
        config: { ...row.config },
        updatedAt: row.replicaUpdatedAt ?? '',
        deletedAt: null,
      }
    }
    lastLiveRemote.value = next
  }

  function isDirty(provider: StoredProvider) {
    const remote = lastLiveRemote.value[provider.id]
    if (!remote)
      return true
    return !isEqual(replicaBody(provider), replicaBody(remote))
  }

  const schedulePush = useDebounceFn(() => {
    void pushProviders()
  }, PUSH_DEBOUNCE_MS)

  // Nested config writes skip actions, so the replica payload is watched.
  const replicaSignature = computed(() => {
    const snapshot = snapshotLocal()
    const live = Object.fromEntries(
      Object.entries(snapshot.live).map(([id, row]) => [id, replicaBody(row)]),
    )
    return JSON.stringify({
      live,
      pendingDeletes: snapshot.pendingDeletes,
    })
  })

  watch(replicaSignature, () => {
    void schedulePush()
  })

  const permittedEntries = computed(() => Object.entries(providers.value)
    .filter(([id, provider]) => allowsProviderInstance(id, provider.definitionId)))
  const configs = computed(() => Object.fromEntries(
    permittedEntries.value.map(([providerId, provider]) => [providerId, provider.config]),
  ))
  const listedProviders = computed(() => Object.fromEntries(
    permittedEntries.value.filter(([providerId]) => addedProviders.value[providerId]),
  ))
  const configuredProviders = computed(() => Object.fromEntries(
    permittedEntries.value.map(([providerId, provider]) => [providerId, provider.status === 'configured']),
  ))

  /** The local changes that wait for the account: configured providers that differ from it, and deletions. */
  const accountSyncPending = computed(() => {
    if (!isSyncActive())
      return 0
    const uploads = Object.values(providers.value).filter(provider => isUserProvider(provider) && provider.status === 'configured' && isDirty(provider)).length
    return uploads + Object.keys(pendingDeletes.value).length
  })

  const replicaSyncState = computed(() => {
    if (!isSyncActive())
      return emptyReplicaSyncState

    const states: Record<string, ProviderReplicaSyncState> = {}
    for (const provider of Object.values(providers.value)) {
      if (!isUserProvider(provider))
        continue
      if (!isDirty(provider))
        states[provider.id] = 'synced'
      else if (provider.status === 'configured')
        states[provider.id] = 'pending'
      else
        states[provider.id] = 'not-uploaded'
    }
    return Object.keys(states).length === 0 ? emptyReplicaSyncState : states
  })

  function getProvider(providerId: string) {
    const provider = providers.value[providerId]
    return provider && allowsProviderInstance(providerId, provider.definitionId) ? provider : undefined
  }

  function getProviderConfig(providerId: string) {
    return configs.value[providerId]
  }

  /**
   * Returns the stored provider without its reactive proxy.
   *
   * Spreading the reactive record copies nested config objects as proxies into the raw state.
   * A stored proxy fails `structuredClone` when the config leaves this store.
   */
  function getRawProvider(providerId: string) {
    const provider = getProvider(providerId)
    return provider ? toRaw(provider) : undefined
  }

  function ensureProvider(providerId: string, definitionId: string, config: Record<string, unknown> = {}) {
    if (!allowsProviderInstance(providerId, definitionId))
      throw new Error('Provider unavailable in this distribution')
    const current = getProvider(providerId)
    if (current)
      return current

    const definition = getDefinedProvider(definitionId)
    if (!definition)
      throw new Error(`Provider definition with id "${definitionId}" not found.`)

    const provider: StoredProvider = {
      id: providerId,
      definitionId,
      config,
      status: 'unconfigured',
      configuredBy: definition.configuredBy ?? 'user',
    }
    providers.value[providerId] = provider
    delete pendingDeletes.value[providerId]
    return provider
  }

  function markProviderAdded(providerId: string) {
    addedProviders.value[providerId] = true
  }

  function unmarkProviderAdded(providerId: string) {
    delete addedProviders.value[providerId]
  }

  function setProviderStatus(providerId: string, status: ProviderValidationStatus) {
    const provider = getProvider(providerId)
    if (!provider)
      return

    provider.status = status
    // Config often changes first; validation marks configured later.
    // Push then, or a finished key never uploads.
    if (status === 'configured')
      schedulePush()
  }

  /**
   * Applies configuration fields through the leader-owned provider snapshot.
   *
   * The caller must initialize the provider before this action runs. The leader
   * merges the patch with its current configuration to keep unrelated changes.
   * Returns false if the provider no longer exists.
   */
  async function patchProviderConfig(providerId: string, patch: Record<string, unknown>) {
    const provider = getRawProvider(providerId)
    if (!provider)
      return false

    providers.value[providerId] = {
      ...provider,
      config: { ...provider.config, ...patch },
    }
    return true
  }

  /**
   * Updates the selected model in the leader-owned provider snapshot.
   *
   * Follower renderers must await this action instead of mutating replicated
   * configuration directly, because `state: true` proposals contain the full
   * store and can overwrite newer leader state.
   */
  async function setProviderModel(providerId: string, model: string) {
    const provider = getRawProvider(providerId)
    if (!provider)
      return

    providers.value[providerId] = {
      ...provider,
      config: { ...provider.config, model },
    }
    schedulePush()
  }

  /** Stores a default from a model catalog, for example the server default. A model that the user already picked stays. */
  async function setProviderModelIfUnset(providerId: string, model: string) {
    const provider = getRawProvider(providerId)
    if (!provider)
      return

    const currentModel = provider.config.model
    if (typeof currentModel === 'string' && currentModel.length > 0)
      return

    providers.value[providerId] = {
      ...provider,
      config: { ...provider.config, model },
    }
    schedulePush()
  }

  function applyMerged(merged: ProviderSyncSnapshot) {
    const previousIds = new Set(Object.keys(providers.value))
    const next: Record<string, StoredProvider> = {}
    for (const [id, provider] of Object.entries(providers.value)) {
      if (!isUserProvider(provider))
        next[id] = provider
    }

    for (const [id, provider] of Object.entries(providers.value)) {
      if (isUserProvider(provider) && !merged.live[id])
        unmarkProviderAdded(id)
    }

    for (const [id, row] of Object.entries(merged.live)) {
      const current = providers.value[id]
      next[id] = {
        id: row.id,
        definitionId: row.definitionId,
        config: row.config,
        replicaUpdatedAt: row.replicaUpdatedAt,
        status: current?.status ?? 'unconfigured',
        configuredBy: 'user',
      }
      if (!previousIds.has(id))
        markProviderAdded(id)
    }

    providers.value = next
    pendingDeletes.value = merged.pendingDeletes
  }

  function localWorkingIds() {
    const ids = new Set<string>()
    for (const provider of Object.values(providers.value)) {
      if (isUserProvider(provider) && provider.status === 'configured')
        ids.add(provider.id)
    }
    return ids
  }

  async function remoteWorkingIds(remote: ProviderReplicaRow[]) {
    const ids = new Set<string>()
    for (const row of remote) {
      if (row.deletedAt)
        continue
      if (!remoteWorkingCheck) {
        ids.add(row.id)
        continue
      }
      try {
        if (await remoteWorkingCheck(row))
          ids.add(row.id)
      }
      catch (error) {
        // A check that fails counts as not working, so the local config wins for this row.
        console.warn('[providers] The account config could not be checked:', errorMessageFrom(error))
      }
    }
    return ids
  }

  async function syncProviders() {
    if (!isSyncActive())
      return

    const ownerId = authStore.userId
    const sessionVersion = authStore.sessionVersion
    if (profilesStore.activeProfile.boundAccountId !== ownerId) {
      if (!await profilesStore.ensureAccountProfile(ownerId))
        return
      if (!isSyncActive() || authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
        return
    }

    if (syncInFlight) {
      await syncInFlight
      return syncProviders()
    }

    syncInFlight = (async () => {
      try {
        const remote = await service.listRemote(client)
        if (!isSyncActive() || authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
          return
        const merged = mergeProviderSync(snapshotLocal(), remote, {
          local: localWorkingIds(),
          remote: await remoteWorkingIds(remote),
        })
        if (!isSyncActive() || authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
          return
        applyMerged(merged)
        indexAcceptedReplica(merged, remote)
        replicaMerged = true
      }
      catch (error) {
        console.warn('[providers] The account configs could not be read:', errorMessageFrom(error))
        return
      }
      await pushProviders()
      for (const hook of afterSyncHooks)
        await hook()
    })()

    try {
      await syncInFlight
    }
    finally {
      syncInFlight = undefined
    }
  }

  async function pushProviders() {
    if (!isSyncActive())
      return

    const ownerId = authStore.userId
    const sessionVersion = authStore.sessionVersion
    if (profilesStore.activeProfile.boundAccountId !== ownerId) {
      if (!await profilesStore.ensureAccountProfile(ownerId))
        return
      if (!isSyncActive() || authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
        return
    }

    const toUpsert = Object.values(providers.value).filter(provider =>
      isUserProvider(provider) && isDirty(provider) && provider.status === 'configured',
    )

    if (!replicaMerged) {
      if (toUpsert.length === 0 && Object.keys(pendingDeletes.value).length === 0)
        return
      return syncProviders()
    }

    for (const provider of toUpsert) {
      if (!isSyncActive() || authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
        return
      try {
        const remote = await service.upsertRemote(client, {
          id: provider.id,
          definitionId: provider.definitionId,
          config: provider.config,
        })
        if (authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
          return
        const current = providers.value[provider.id]
        if (current)
          current.replicaUpdatedAt = remote.updatedAt
        lastLiveRemote.value = {
          ...lastLiveRemote.value,
          [provider.id]: remote,
        }
      }
      catch (error) {
        console.warn('[providers] A config did not upload:', errorMessageFrom(error))
        return
      }
    }

    await sendPendingDeletes(ownerId, sessionVersion)
  }

  /**
   * Sends the deletions that this device queued. The provider routes write the same fields as the settings sync, so
   * a deletion that waited from before the account sync still reaches the account after it.
   */
  async function sendPendingDeletes(ownerId: string, sessionVersion: number) {
    for (const id of Object.keys(pendingDeletes.value)) {
      if (!canReachAccount() || authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
        return
      try {
        await service.deleteRemote(client, id)
        if (authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion)
          return
        delete pendingDeletes.value[id]
        const nextRemote = { ...lastLiveRemote.value }
        delete nextRemote[id]
        lastLiveRemote.value = nextRemote
      }
      catch (error) {
        console.warn('[providers] A deletion did not reach the account:', errorMessageFrom(error))
        return
      }
    }
  }

  const periodicSync = useIntervalFn(
    () => {
      void syncProviders()
    },
    PULL_INTERVAL_MS,
    { immediate: false },
  )

  authStore.onAuthenticated(() => {
    void syncProviders()
    // With the account sync, the change feed starts each run, so the timer stays off.
    if (!accountSyncAttached.value)
      periodicSync.resume()
  })

  /**
   * The account sync of this window calls it when the feature turns on or off. While on, the connections sync as
   * settings, and this store keeps no timer and sends nothing. Each window calls it for itself, so it is no synced action.
   */
  function attachAccountSync(attached: boolean) {
    accountSyncAttached.value = attached
    if (attached)
      periodicSync.pause()
    else if (authStore.isAuthenticated)
      periodicSync.resume()
  }

  /** The deletions that waited from before the account sync. The action runs in the leader window. */
  async function sendQueuedDeletions() {
    if (!accountSyncAttached.value || !canReachAccount())
      return
    await sendPendingDeletes(authStore.userId, authStore.sessionVersion)
  }
  watch(() => accountSyncAttached.value && canReachAccount() && Object.keys(pendingDeletes.value).length > 0, (waiting) => {
    if (waiting)
      void useProviderConfigStore(pinia).sendQueuedDeletions()
  })

  /** The connections that this window knows, so a connection from the account gets listed as the provider routes did. */
  let knownProviderIds = new Set(Object.keys(providers.value))
  watch(() => Object.keys(providers.value), (ids) => {
    knownProviderIds = new Set(ids)
  })

  // The account sync writes the connections of other devices in the leader window, with the source `account`.
  // A new connection gets listed, a removed one leaves the list, and the checks of the provider store run.
  const stopAccountChanges = settingsRuntime.subscribe('profile', PROVIDERS_SETTING, (value, _deleted, source) => {
    if (!accountSyncAttached.value || source !== 'account')
      return
    const ids = new Set(Object.keys(isPlainObject(value) ? value : {}))
    for (const id of ids) {
      if (!knownProviderIds.has(id))
        markProviderAdded(id)
    }
    for (const id of knownProviderIds) {
      if (!ids.has(id))
        unmarkProviderAdded(id)
    }
    knownProviderIds = ids
    void (async () => {
      for (const hook of afterSyncHooks)
        await hook()
    })().catch(error => console.warn('[providers] The checks after an account change failed:', errorMessageFrom(error)))
  })
  onScopeDispose(stopAccountChanges)

  authStore.onLogout(() => {
    periodicSync.pause()
    replicaMerged = false
    lastLiveRemote.value = {}
  })

  // A sync that the switch turns on catches up at once. `syncProviders` is leader-routed and merges
  // to the same result when several windows call it. While the switch is off, the periodic sync returns early.
  watch(() => syncPreferences.isEnabled('settings'), async (enabled) => {
    if (enabled)
      await useProviderConfigStore(pinia).syncProviders()
  })

  async function addProvider(definitionId: string, initialConfig: Record<string, unknown> = {}) {
    const provider = ensureProvider(nanoid(), definitionId, initialConfig)
    markProviderAdded(provider.id)
    schedulePush()
    return provider
  }

  async function removeProvider(providerId: string) {
    const provider = providers.value[providerId]
    if (!provider)
      return

    // The provider routes send the deletion also with the account sync: a device without field history for the
    // connection would take the account copy back before the removal of the entry reached the account.
    if (isUserProvider(provider))
      pendingDeletes.value[providerId] = new Date().toISOString()

    delete providers.value[providerId]
    unmarkProviderAdded(providerId)
    const nextRemote = { ...lastLiveRemote.value }
    delete nextRemote[providerId]
    lastLiveRemote.value = nextRemote
    schedulePush()
  }

  async function updateProviderConfig(providerId: string, config: Record<string, unknown>, status: ProviderValidationStatus) {
    const provider = getProvider(providerId)
    if (!provider)
      return

    const next: StoredProvider = {
      ...provider,
      config: { ...config },
      status,
    }
    providers.value[providerId] = next
    schedulePush()
    return next
  }

  async function resetProviders() {
    providers.value = {}
    addedProviders.value = {}
    pendingDeletes.value = {}
    lastLiveRemote.value = {}
    replicaMerged = false
  }

  return {
    providers,
    configs,
    addedProviders,
    pendingDeletes,
    listedProviders,
    configuredProviders,
    replicaSyncState,
    accountSyncPending,

    getProvider,
    getProviderConfig,
    ensureProvider,
    markProviderAdded,
    unmarkProviderAdded,
    setProviderStatus,
    patchProviderConfig,
    setProviderModel,
    setProviderModelIfUnset,
    syncProviders,
    pushProviders,
    sendQueuedDeletions,
    addProvider,
    removeProvider,
    updateProviderConfig,
    resetProviders,
    onAfterSync,
    onRemoteWorking,
    attachAccountSync,
  }
}, {
  synced: {
    actions: [
      'ensureProvider',
      'markProviderAdded',
      'unmarkProviderAdded',
      'setProviderStatus',
      'patchProviderConfig',
      'setProviderModel',
      'setProviderModelIfUnset',
      'syncProviders',
      'pushProviders',
      'sendQueuedDeletions',
      'addProvider',
      'removeProvider',
      'updateProviderConfig',
      'resetProviders',
    ],
    state: true,
  },
})
