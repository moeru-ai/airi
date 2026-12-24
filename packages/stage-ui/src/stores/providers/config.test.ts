import type { InferenceServiceProvider } from '../../libs/providers/types'

import { applyRemoteProfileSetting } from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, isProxy, nextTick, toRaw } from 'vue'

import { useSyncPreferencesStore } from '../sync-preferences'
import { useProviderConfigStore } from './config'

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>()

  get length() {
    return this.values.size
  }

  clear() {
    this.values.clear()
  }

  getItem(key: string) {
    return this.values.get(key) ?? null
  }

  key(index: number) {
    return [...this.values.keys()][index] ?? null
  }

  removeItem(key: string) {
    this.values.delete(key)
  }

  setItem(key: string, value: string) {
    this.values.set(key, value)
  }
}

const { authState, authHooks, mocks } = vi.hoisted(() => ({
  authState: {
    isAuthenticated: false,
  },
  authHooks: {
    logout: undefined as (() => void) | undefined,
  },
  mocks: {
    client: {},
    service: {
      listRemote: vi.fn(),
      upsertRemote: vi.fn(),
      deleteRemote: vi.fn(),
    },
  },
}))

vi.mock('../../composables/api', () => ({ client: mocks.client }))
vi.mock('../../services/inference-service-providers', () => ({
  inferenceServiceProvidersService: mocks.service,
}))
vi.mock('../auth', () => ({
  useAuthStore: () => ({
    get isAuthenticated() {
      return authState.isAuthenticated
    },
    get isSessionVerified() {
      return true
    },
    get userId() {
      return authState.isAuthenticated ? 'test-user' : 'local'
    },
    get sessionVersion() {
      return 0
    },
    onAuthenticated: (hook: () => void) => {
      if (authState.isAuthenticated)
        hook()
      return () => {}
    },
    onLogout: (hook: () => void) => {
      authHooks.logout = hook
      return () => {}
    },
  }),
}))
vi.mock('../../libs/providers', () => ({
  getDefinedProvider: vi.fn(() => ({ id: 'openai-compatible', name: 'OpenAI Compatible' })),
}))

const localProvider = {
  id: 'local-provider',
  definitionId: 'openai-compatible',
  config: { apiKey: 'sk-local' },
  status: 'unconfigured',
  configuredBy: 'user',
} satisfies InferenceServiceProvider

const officialProvider = {
  id: 'official-provider',
  definitionId: 'official-provider',
  config: {},
  status: 'configured',
  configuredBy: 'authentication',
} satisfies InferenceServiceProvider

function installStore() {
  const app = createApp({})
  const pinia = createPinia()
  app.use(pinia)
  setActivePinia(pinia)
  return useProviderConfigStore()
}

describe('provider config store', () => {
  beforeEach(() => {
    const storage = new MemoryStorage()
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
      localStorage: storage,
      removeEventListener: vi.fn(),
    })
    authState.isAuthenticated = false
    mocks.service.listRemote.mockResolvedValue([])
    mocks.service.upsertRemote.mockImplementation(async (_client, provider) => ({
      id: provider.id,
      definitionId: provider.definitionId,
      config: provider.config,
      updatedAt: '2026-01-02T00:00:00.000Z',
      deletedAt: null,
    }))
    mocks.service.deleteRemote.mockResolvedValue(undefined)
  })

  afterEach(() => {
    authHooks.logout?.()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('sends no request while the settings sync is off on this device', async () => {
    const store = installStore()
    useSyncPreferencesStore().setEnabled('settings', false)
    store.providers[localProvider.id] = { ...localProvider, status: 'configured' }
    authState.isAuthenticated = true

    await store.syncProviders()
    await store.pushProviders()

    expect(mocks.service.listRemote).not.toHaveBeenCalled()
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()
    expect(store.replicaSyncState).toEqual({})
  })

  it('sends no sync request while the account sync carries the providers as settings, and still sends a deletion', async () => {
    const store = installStore()
    store.attachAccountSync(true)
    store.providers[localProvider.id] = { ...localProvider, status: 'configured' }
    authState.isAuthenticated = true

    await store.syncProviders()
    await store.pushProviders()
    await store.removeProvider(localProvider.id)

    expect(mocks.service.listRemote).not.toHaveBeenCalled()
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()
    expect(store.accountSyncPending).toBe(0)
    await vi.waitFor(() => expect(mocks.service.deleteRemote).toHaveBeenCalledWith(mocks.client, localProvider.id))
    await vi.waitFor(() => expect(store.pendingDeletes).toEqual({}))
  })

  it('sends a deletion that waited from before the account sync through the provider routes', async () => {
    const store = installStore()
    store.pendingDeletes[localProvider.id] = '2026-12-01T00:00:00.000Z'
    authState.isAuthenticated = true

    store.attachAccountSync(true)

    await vi.waitFor(() => expect(mocks.service.deleteRemote).toHaveBeenCalledWith(mocks.client, localProvider.id))
    await vi.waitFor(() => expect(store.pendingDeletes).toEqual({}))
  })

  it('lists a connection that the account sync brings, and unlists one that it removes', async () => {
    const store = installStore()
    store.attachAccountSync(true)

    applyRemoteProfileSetting({
      key: 'providers.configured',
      namespace: 'providers',
      value: { 'from-account': { id: 'from-account', definitionId: localProvider.definitionId, config: {}, status: 'unconfigured', configuredBy: 'user' } },
      revision: 0,
      dirty: 0,
      syncGroup: 'providers',
      secret: true,
      updatedAt: Date.now() + 1000,
      deletedAt: null,
    })
    expect(store.addedProviders).toEqual({ 'from-account': true })

    applyRemoteProfileSetting({
      key: 'providers.configured',
      namespace: 'providers',
      value: {},
      revision: 0,
      dirty: 0,
      syncGroup: 'providers',
      secret: true,
      updatedAt: Date.now() + 2000,
      deletedAt: null,
    })
    expect(store.addedProviders).toEqual({})
  })

  it('syncs the changes of this device when the settings sync turns on again', async () => {
    const store = installStore()
    const syncPreferences = useSyncPreferencesStore()
    syncPreferences.setEnabled('settings', false)
    store.providers[localProvider.id] = { ...localProvider, status: 'configured' }
    authState.isAuthenticated = true
    await nextTick()

    syncPreferences.setEnabled('settings', true)

    await vi.waitFor(() => expect(mocks.service.upsertRemote).toHaveBeenCalledTimes(1))
    expect(mocks.service.listRemote).toHaveBeenCalledTimes(1)
    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(mocks.client, {
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: localProvider.config,
    })
  })

  it('merges a remote list into the local snapshot', async () => {
    mocks.service.listRemote.mockResolvedValue([{
      id: 'remote-provider',
      definitionId: 'openai-compatible',
      config: { apiKey: 'sk-remote' },
      updatedAt: '2026-01-02T00:00:00.000Z',
      deletedAt: null,
    }])
    const store = installStore()
    const afterSync = vi.fn()
    store.onAfterSync(afterSync)
    store.providers[localProvider.id] = { ...localProvider }
    authState.isAuthenticated = true

    await store.syncProviders()

    expect(store.providers[localProvider.id]?.config).toEqual({ apiKey: 'sk-local' })
    expect(store.providers[localProvider.id]?.replicaUpdatedAt).toBeUndefined()
    expect(store.listedProviders['remote-provider']?.config).toEqual({ apiKey: 'sk-remote' })
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()
    expect(afterSync).toHaveBeenCalledTimes(1)
  })

  // https://github.com/moeru-ai/airi/pull/2471#discussion_r3970904545
  it('uploads a local edit after the login replica pull fails', async () => {
    // ROOT CAUSE:
    //
    // onAuthenticated pulls once. If listRemote fails, catch returns and
    // replicaMerged stays false. schedulePush and pushProviders then no-op
    // for the rest of the session.
    //
    // A later push retries the pull. After that pull succeeds, dirty
    // configured rows upload.
    vi.useFakeTimers()
    mocks.service.listRemote.mockRejectedValueOnce(new Error('remote unavailable'))
    mocks.service.listRemote.mockResolvedValue([])
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, status: 'configured' }
    authState.isAuthenticated = true

    await store.syncProviders()
    expect(store.providers[localProvider.id]).toEqual({ ...localProvider, status: 'configured' })
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()

    store.providers[localProvider.id].config.apiKey = 'sk-edited'
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)

    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(
      mocks.client,
      expect.objectContaining({
        id: localProvider.id,
        config: { apiKey: 'sk-edited' },
      }),
    )
  })

  it('does not upload official providers', async () => {
    const store = installStore()
    store.providers[officialProvider.id] = { ...officialProvider }
    store.providers[localProvider.id] = { ...localProvider, status: 'configured' }
    authState.isAuthenticated = true

    await store.syncProviders()

    expect(store.providers[officialProvider.id]).toEqual(officialProvider)
    expect(mocks.service.upsertRemote).toHaveBeenCalledTimes(1)
    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(
      mocks.client,
      expect.objectContaining({ id: localProvider.id }),
    )
  })

  it('does not upload an unconfigured local edit after sync', async () => {
    // ROOT CAUSE:
    //
    // Settings pages write config as the user types. A cleared API key stayed
    // unconfigured, but debounce still uploaded it. The newer empty replica
    // then won on the other device and dropped the working key.
    //
    // Cloud only accepts a replica after this device marks the provider
    // configured.
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: { apiKey: 'sk-local' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    mocks.service.upsertRemote.mockClear()

    await store.updateProviderConfig(localProvider.id, { apiKey: '' }, 'unconfigured')
    await store.pushProviders()
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()

    await store.updateProviderConfig(localProvider.id, { apiKey: 'sk-edited' }, 'configured')
    await store.pushProviders()
    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(
      mocks.client,
      expect.objectContaining({
        id: localProvider.id,
        config: { apiKey: 'sk-edited' },
      }),
    )
  })

  it('uploads a nested Pinia config mutation after sync', async () => {
    // ROOT CAUSE:
    //
    // Settings pages write provider.config fields in place, which is normal
    // Pinia state. Cloud replica used to push only from named actions, so
    // those edits never uploaded.
    //
    // The store now watches the replica payload and debounce-pushes it.
    vi.useFakeTimers()
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, status: 'configured', replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: { apiKey: 'sk-local' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    await vi.advanceTimersByTimeAsync(1000)
    mocks.service.upsertRemote.mockClear()

    store.providers[localProvider.id].config.apiKey = 'sk-edited'
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)

    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(
      mocks.client,
      expect.objectContaining({
        id: localProvider.id,
        config: { apiKey: 'sk-edited' },
      }),
    )
  })

  it('adds a local provider instance without a remote create', async () => {
    const store = installStore()

    const added = await store.addProvider('openai-compatible', { apiKey: 'sk-new' })

    expect(added.definitionId).toBe('openai-compatible')
    expect(store.listedProviders[added.id]?.config).toEqual({ apiKey: 'sk-new' })
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()
  })

  it('keeps a local delete through a pull that still returns the live row', async () => {
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: localProvider.config,
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    await store.removeProvider(localProvider.id)
    await store.syncProviders()
    await store.pushProviders()

    expect(store.providers[localProvider.id]).toBeUndefined()
    expect(mocks.service.deleteRemote).toHaveBeenCalledWith(
      mocks.client,
      localProvider.id,
    )
  })

  it('cancels a pending delete when the same id is ensured again', async () => {
    // ROOT CAUSE:
    //
    // removeProvider left the id in pendingDeletes. ensureProvider revived
    // the same id and left the tombstone. Push then deleted the replica.
    //
    // Recreating the live row cancels the local tombstone.
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: localProvider.config,
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    await store.removeProvider(localProvider.id)
    mocks.service.deleteRemote.mockClear()

    store.ensureProvider(localProvider.id, localProvider.definitionId, { apiKey: 'sk-new' })

    expect(store.pendingDeletes[localProvider.id]).toBeUndefined()

    await store.pushProviders()

    expect(mocks.service.deleteRemote).not.toHaveBeenCalled()
  })

  it('wipes local providers without tombstoning the cloud replica', async () => {
    // ROOT CAUSE:
    //
    // Reset called removeProvider for each row. That wrote pendingDeletes
    // and the replica watcher tombstoned the cloud replica.
    //
    // Reset clears local rows only. The next pull restores.
    vi.useFakeTimers()
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    store.providers[officialProvider.id] = { ...officialProvider }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: localProvider.config,
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    await vi.advanceTimersByTimeAsync(1000)
    store.pendingDeletes['already-gone'] = '2026-01-01T00:00:00.000Z'
    mocks.service.deleteRemote.mockClear()
    mocks.service.upsertRemote.mockClear()

    await store.resetProviders()
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)

    expect(store.providers[localProvider.id]).toBeUndefined()
    expect(store.providers[officialProvider.id]).toBeUndefined()
    expect(store.pendingDeletes[localProvider.id]).toBeUndefined()
    expect(store.pendingDeletes['already-gone']).toBeUndefined()
    expect(mocks.service.deleteRemote).not.toHaveBeenCalled()
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()

    await store.syncProviders()

    expect(store.providers[localProvider.id]?.config).toEqual(localProvider.config)
    expect(mocks.service.deleteRemote).not.toHaveBeenCalled()
  })

  it('does not list a pre-existing local settings provider after sync', async () => {
    const store = installStore()
    store.providers.openai = {
      id: 'openai',
      definitionId: 'openai-compatible',
      config: { apiKey: 'sk-local' },
      status: 'configured',
      configuredBy: 'user',
    }
    authState.isAuthenticated = true

    await store.syncProviders()

    expect(store.listedProviders.openai).toBeUndefined()
    expect(store.providers.openai?.config).toEqual({ apiKey: 'sk-local' })
  })

  it('does not upload when only status changes', async () => {
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: localProvider.config,
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    mocks.service.upsertRemote.mockClear()

    store.setProviderStatus(localProvider.id, 'configured')
    await store.pushProviders()

    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/pull/2471#discussion_r3997076532
  it('does not upload when config keys are in a different order', async () => {
    // ROOT CAUSE:
    //
    // isDirty compared JSON.stringify of replica bodies. Same values with
    // different key insertion order produced different strings. A local row
    // that won the merge then uploaded an unchanged config.
    //
    // isEqual compares keys and values, so key order does not mark dirty.
    const store = installStore()
    store.providers[localProvider.id] = {
      ...localProvider,
      status: 'configured',
      config: { baseUrl: 'https://api.example.com', apiKey: 'sk-local' },
      replicaUpdatedAt: '2026-01-02T00:00:00.000Z',
    }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: { apiKey: 'sk-local', baseUrl: 'https://api.example.com' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()

    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()
  })

  it('patches configuration through the owning provider record', async () => {
    const store = installStore()
    store.providers[localProvider.id] = {
      ...localProvider,
      config: { baseUrl: 'https://example.com/v1/' },
    }

    expect(await store.patchProviderConfig(localProvider.id, { apiKey: 'sk-test' })).toBe(true)
    expect(store.getProviderConfig(localProvider.id)).toEqual({
      apiKey: 'sk-test',
      baseUrl: 'https://example.com/v1/',
    })
  })

  it('keeps nested configuration cloneable after a patch or a model change', async () => {
    const store = installStore()
    store.providers[localProvider.id] = {
      ...localProvider,
      config: { voiceSettings: { stability: 0.5 } },
    }

    await store.patchProviderConfig(localProvider.id, { apiKey: 'sk-test' })
    await store.setProviderModel(localProvider.id, 'model-a')

    const stored = toRaw(store.getProviderConfig(localProvider.id))
    expect(isProxy(stored.voiceSettings)).toBe(false)
    expect(structuredClone(stored)).toEqual({
      apiKey: 'sk-test',
      model: 'model-a',
      voiceSettings: { stability: 0.5 },
    })
  })

  it('returns a cloneable provider when the same id is ensured twice', () => {
    // ROOT CAUSE:
    //
    // A page and its settings form ensured the same new provider on mount.
    // The second call returned the reactive proxy of the stored provider.
    // The synced store clones action results, and a proxy cannot be cloned.
    const store = installStore()
    store.ensureProvider(localProvider.id, localProvider.definitionId, localProvider.config)

    const provider = store.ensureProvider(localProvider.id, localProvider.definitionId)

    expect(structuredClone(provider)).toEqual(localProvider)
  })

  it('does not create an incomplete provider while patching configuration', async () => {
    const store = installStore()

    expect(await store.patchProviderConfig('missing-provider', { apiKey: 'sk-test' })).toBe(false)
    expect(store.getProvider('missing-provider')).toBeUndefined()
  })

  it('uploads a dirty replica when status becomes configured', async () => {
    vi.useFakeTimers()
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, replicaUpdatedAt: '2026-01-01T00:00:00.000Z' }
    mocks.service.listRemote.mockResolvedValue([{
      id: localProvider.id,
      definitionId: localProvider.definitionId,
      config: { apiKey: 'sk-local' },
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    }])
    authState.isAuthenticated = true

    await store.syncProviders()
    await vi.advanceTimersByTimeAsync(1000)
    mocks.service.upsertRemote.mockClear()

    store.providers[localProvider.id].config.apiKey = 'sk-edited'
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.service.upsertRemote).not.toHaveBeenCalled()

    store.setProviderStatus(localProvider.id, 'configured')
    await vi.advanceTimersByTimeAsync(1000)

    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(
      mocks.client,
      expect.objectContaining({
        id: localProvider.id,
        config: { apiKey: 'sk-edited' },
      }),
    )
  })

  it('hides replica sync state while signed out', () => {
    const store = installStore()
    store.providers[localProvider.id] = { ...localProvider, status: 'configured' }
    expect(store.replicaSyncState).toEqual({})
  })

  it('marks a signed-in provider pending, not uploaded, or synced', async () => {
    const store = installStore()
    authState.isAuthenticated = true
    store.providers[localProvider.id] = { ...localProvider, status: 'unconfigured' }
    store.providers[officialProvider.id] = { ...officialProvider }

    expect(store.replicaSyncState[localProvider.id]).toBe('not-uploaded')
    expect(store.replicaSyncState[officialProvider.id]).toBeUndefined()

    await store.updateProviderConfig(localProvider.id, { apiKey: 'sk-edited' }, 'configured')
    expect(store.replicaSyncState[localProvider.id]).toBe('pending')

    await store.syncProviders()
    expect(store.replicaSyncState[localProvider.id]).toBe('synced')
    expect(mocks.service.upsertRemote).toHaveBeenCalledWith(
      mocks.client,
      expect.objectContaining({
        id: localProvider.id,
        config: { apiKey: 'sk-edited' },
      }),
    )
  })

  it('pulls the replica every five minutes while signed in', async () => {
    vi.useFakeTimers()
    authState.isAuthenticated = true
    installStore()
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.service.listRemote).toHaveBeenCalledTimes(1)

    mocks.service.listRemote.mockClear()
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1)
    expect(mocks.service.listRemote).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(mocks.service.listRemote).toHaveBeenCalledTimes(1)

    authState.isAuthenticated = false
    authHooks.logout?.()
    mocks.service.listRemote.mockClear()
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(mocks.service.listRemote).not.toHaveBeenCalled()
  })
})
