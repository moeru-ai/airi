import type {} from 'pinia-plugin-synced'

import type { InferenceServiceProvider, ProviderValidationStatus } from '../../libs/providers/types'
import type { ProviderReplicaRow } from '../../services/inference-service-providers'
import type { ProviderSyncRow, ProviderSyncSnapshot } from './merge'

import { errorMessageFrom } from '@moeru/std'
import { useDebounceFn, useIntervalFn, useLocalStorage } from '@vueuse/core'
import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia } from 'pinia'
import { computed, shallowRef, toRaw, watch } from 'vue'

import { client } from '../../composables/api'
import { documentSyncRepo } from '../../database/repos/document-sync.repo'
import { claimAccountData } from '../../libs/account-data'
import { CHARACTER_CARDS_SYNC_STATE_NAME } from '../../libs/character-card-sync'
import { getDefinedProvider } from '../../libs/providers'
import { inferenceServiceProvidersService as service } from '../../services/inference-service-providers'
import { useAuthStore } from '../auth'
import { useSyncPreferencesStore } from '../sync-preferences'
import { mergeProviderSync } from './merge'

const providerStorageOptions = {
  // pinia-plugin-synced is the only cross-window propagation channel for this
  // store. Listening to storage events would feed replicated state back into
  // the leader as a new state proposal.
  listenToStorageChanges: false,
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

/** Names the providers in the record of which account owns the local data. */
const ACCOUNT_DATA_FEATURE = 'providers'

/** The providers that an account configured, left on this device when another account signed in. */
interface ProviderArchive {
  providers: Record<string, StoredProvider>
  addedProviders: Record<string, boolean>
  pendingDeletes: Record<string, string | null>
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
  const syncPreferences = useSyncPreferencesStore()
  /**
   * Providers sync only while an account is signed in and the provider sync switch is on.
   * While it is off, changes stay dirty and deletions stay in `pendingDeletes`, so the next sync sends them.
   */
  function isSyncActive() {
    return authStore.isAuthenticated && authStore.isSessionVerified && syncPreferences.isEnabled('providers')
  }
  const providers = useLocalStorage<Record<string, StoredProvider>>('settings/providers/configured', {}, providerStorageOptions)
  const addedProviders = useLocalStorage<Record<string, boolean>>('settings/providers/added', {}, providerStorageOptions)
  const pendingDeletes = useLocalStorage<Record<string, string | null>>('settings/providers/pending-deletes', {}, providerStorageOptions)
  const legacyConfigs = useLocalStorage<Record<string, Record<string, unknown>>>('settings/credentials/providers', {}, providerStorageOptions)

  const lastLiveRemote = shallowRef<Record<string, ProviderReplicaRow>>({})
  /** The account whose replica the local providers merged with last. A push goes only to that account. */
  let replicaOwner: string | undefined
  let syncInFlight: Promise<void> | undefined
  const afterSyncHooks: Array<() => void | Promise<void>> = []
  let remoteWorkingCheck: ((row: ProviderReplicaRow) => Promise<boolean>) | undefined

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

  const configs = computed(() => Object.fromEntries(
    Object.entries(providers.value).map(([providerId, provider]) => [providerId, provider.config]),
  ))
  const listedProviders = computed(() => Object.fromEntries(
    Object.entries(providers.value).filter(([providerId]) => addedProviders.value[providerId]),
  ))
  const configuredProviders = computed(() => Object.fromEntries(
    Object.entries(providers.value).map(([providerId, provider]) => [providerId, provider.status === 'configured']),
  ))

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
    return providers.value[providerId]
  }

  function getProviderConfig(providerId: string) {
    return providers.value[providerId]?.config
  }

  /**
   * Returns the stored provider without its reactive proxy.
   *
   * Spreading the reactive record copies nested config objects as proxies into the raw state.
   * A stored proxy fails `structuredClone` when the config leaves this store.
   */
  function getRawProvider(providerId: string) {
    const provider = providers.value[providerId]
    return provider ? toRaw(provider) : undefined
  }

  function ensureProvider(providerId: string, definitionId: string, config: Record<string, unknown> = {}) {
    const current = providers.value[providerId]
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
    const provider = providers.value[providerId]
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
      catch {}
    }
    return ids
  }

  /**
   * Stores the providers of the account that leaves, and brings back the providers of the account that signs in.
   * Providers that the sign-in configures stay, because they follow the session, not the account.
   */
  async function replaceAccountProviders(archive: ProviderArchive | undefined) {
    const kept: Record<string, StoredProvider> = {}
    const keptAdded: Record<string, boolean> = {}
    for (const [id, provider] of Object.entries(providers.value)) {
      if (isUserProvider(provider))
        continue
      kept[id] = provider
      if (addedProviders.value[id])
        keptAdded[id] = true
    }
    providers.value = { ...kept, ...archive?.providers }
    addedProviders.value = { ...keptAdded, ...archive?.addedProviders }
    pendingDeletes.value = { ...archive?.pendingDeletes }
    lastLiveRemote.value = {}
    replicaOwner = undefined
  }

  /**
   * Makes the providers on this device belong to the signed-in account, even while provider sync is off. The keys
   * of another account that used this device then never reach this account.
   */
  async function claimProviders(ownerId: string) {
    await claimAccountData<ProviderArchive>(ACCOUNT_DATA_FEATURE, ownerId, {
      capture: () => {
        const owned = Object.fromEntries(Object.entries(providers.value).filter(([, provider]) => isUserProvider(provider)))
        return JSON.parse(JSON.stringify({
          providers: owned,
          addedProviders: Object.fromEntries(Object.keys(owned).filter(id => addedProviders.value[id]).map(id => [id, true])),
          pendingDeletes: pendingDeletes.value,
        })) as ProviderArchive
      },
      restore: replaceAccountProviders,
      // Providers keep no sync state of their own. The accounts that synchronized characters here are the same
      // accounts that signed in here.
      previousAccounts: () => documentSyncRepo.accounts(CHARACTER_CARDS_SYNC_STATE_NAME),
    })
  }

  async function syncProviders() {
    // During a sign-in, `userId` still names the previous account while requests send the new token.
    if (!authStore.isAuthenticated || !authStore.isSessionVerified)
      return

    if (syncInFlight) {
      await syncInFlight
      return syncProviders()
    }

    const ownerId = authStore.userId
    const sessionVersion = authStore.sessionVersion
    const isCurrent = () => authStore.userId === ownerId && authStore.sessionVersion === sessionVersion
    syncInFlight = (async () => {
      try {
        await claimProviders(ownerId)
      }
      catch (error) {
        // Nothing is sent before the providers belong to this account. The next sync claims them again.
        console.error('[provider-sync] Failed to claim the local providers for the account:', errorMessageFrom(error))
        return
      }
      if (!isSyncActive() || !isCurrent())
        return

      try {
        const remote = await service.listRemote(client)
        if (!isCurrent())
          return
        const merged = mergeProviderSync(snapshotLocal(), remote, {
          local: localWorkingIds(),
          remote: await remoteWorkingIds(remote),
        })
        applyMerged(merged)
        indexAcceptedReplica(merged, remote)
        replicaOwner = ownerId
      }
      catch {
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

    const toUpsert = Object.values(providers.value).filter(provider =>
      isUserProvider(provider) && isDirty(provider) && provider.status === 'configured',
    )

    // The local providers must have merged with the replica of this account. Before that, they can be the
    // providers of another account, and `lastLiveRemote` describes another replica.
    if (replicaOwner !== authStore.userId) {
      if (toUpsert.length === 0 && Object.keys(pendingDeletes.value).length === 0)
        return
      return syncProviders()
    }

    for (const provider of toUpsert) {
      try {
        const remote = await service.upsertRemote(client, {
          id: provider.id,
          definitionId: provider.definitionId,
          config: provider.config,
        })
        const current = providers.value[provider.id]
        if (current)
          current.replicaUpdatedAt = remote.updatedAt
        lastLiveRemote.value = {
          ...lastLiveRemote.value,
          [provider.id]: remote,
        }
      }
      catch {
        return
      }
    }

    for (const id of Object.keys(pendingDeletes.value)) {
      try {
        await service.deleteRemote(client, id)
        delete pendingDeletes.value[id]
        const nextRemote = { ...lastLiveRemote.value }
        delete nextRemote[id]
        lastLiveRemote.value = nextRemote
      }
      catch {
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
    periodicSync.resume()
  })

  authStore.onLogout(() => {
    periodicSync.pause()
  })

  // `onAuthenticated` can fire before the session is verified, and that sync returns early. A verified session
  // claims the providers for its account and syncs them.
  watch(() => authStore.verifiedSession?.userId, async (verifiedUserId) => {
    if (verifiedUserId)
      await useProviderConfigStore(pinia).syncProviders()
  })

  // A sync that the switch turns on catches up at once. `syncProviders` is leader-routed and merges
  // to the same result when several windows call it. While the switch is off, the periodic sync returns early.
  watch(() => syncPreferences.isEnabled('providers'), async (enabled) => {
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
    const provider = providers.value[providerId]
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
    replicaOwner = undefined
  }

  return {
    providers,
    configs,
    addedProviders,
    pendingDeletes,
    listedProviders,
    configuredProviders,
    replicaSyncState,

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
    addProvider,
    removeProvider,
    updateProviderConfig,
    resetProviders,
    onAfterSync,
    onRemoteWorking,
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
      'addProvider',
      'removeProvider',
      'updateProviderConfig',
      'resetProviders',
    ],
    state: true,
  },
})
