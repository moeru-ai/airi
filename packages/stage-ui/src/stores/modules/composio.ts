import type {
  ComposioBackendAdapter,
  ComposioDiscoveredTool,
  ComposioExecuteToolResponse,
  ComposioInitiateConnectionResponse,
  ComposioSearchToolsResponse,
} from '../../services/composio'
import type {
  ComposioSource,
  ComposioSyncedSettings,
  ComposioToolkitRecord,
} from '../../services/composio-merge'

import { errorMessageFrom } from '@moeru/std'
import { useLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { useDebounceFn } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import { client } from '../../composables/api'
import {
  createCloudComposioClient,
  createLocalComposioAdapter,
  DEFAULT_COMPOSIO_BASE_URL,
} from '../../services/composio'
import {
  inferToolkitFromToolSlug,
  mergeComposioSettingsSync,
  mergeComposioToolkits,
  normalizeToolkitSlug,
} from '../../services/composio-merge'
import { COMPOSIO_TOOLSET_PROMPT } from '../../tools/composio'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'
import { useAuthStore } from '../auth'
import { useSyncPreferencesStore } from '../sync-preferences'

const SYNC_PUSH_DEBOUNCE_MS = 800
const DEFAULT_TOOLKIT_LIMIT = 40

/**
 * Dual-track Composio store supporting both signed-out local BYOK usage and
 * signed-in AIRI Cloud hosted connections with cross-device settings sync.
 *
 * Local state persists in `localStorage`. When the user signs in and sync is
 * enabled for `composio`, preferences merge with the server replica without
 * overwriting a working local BYOK key.
 */
export const useComposioStore = defineStore('composio', () => {
  const authStore = useAuthStore()
  const syncPreferences = useSyncPreferencesStore()
  const toolsetPromptsStore = useLlmToolsetPromptsStore()

  // Persisted device-local settings (available before sign-in).
  const enabled = useLocalStorageManualReset<boolean>('settings/composio/enabled', false)
  const preferredSource = useLocalStorageManualReset<ComposioSource>('settings/composio/preferred-source', 'cloud')
  const localApiKey = useLocalStorageManualReset<string>('settings/composio/local-api-key', '')
  const localBaseUrl = useLocalStorageManualReset<string>('settings/composio/local-base-url', DEFAULT_COMPOSIO_BASE_URL)
  const localUserId = useLocalStorageManualReset<string>('settings/composio/local-user-id', '')
  const toolkitSourceOverrides = useLocalStorageManualReset<Record<string, ComposioSource>>('settings/composio/toolkit-source-overrides', {})
  const disabledToolkits = useLocalStorageManualReset<string[]>('settings/composio/disabled-toolkits', [])
  const settingsUpdatedAt = useLocalStorageManualReset<string | null>('settings/composio/settings-updated-at', null)

  // Runtime-only state (never persisted).
  const cloudAvailable = ref<boolean>(false)
  const cloudChecked = ref<boolean>(false)
  const loading = ref<boolean>(false)
  const syncing = ref<boolean>(false)
  const error = ref<string | null>(null)
  const cloudError = ref<string | null>(null)
  const localError = ref<string | null>(null)
  const cloudToolkits = shallowRef<ComposioToolkitRecord[]>([])
  const localToolkits = shallowRef<ComposioToolkitRecord[]>([])
  const busyToolkits = ref<Record<string, boolean>>({})

  // Maps discovered tool slugs -> owning toolkit slug so executeTool routes to one source.
  const discoveredToolToolkit = new Map<string, string>()

  const cloudClient = createCloudComposioClient(client)
  let localAdapterCache: { cacheKey: string, adapter: ComposioBackendAdapter } | null = null
  let applyingRemoteSync = false
  let cloudStatusRequestId = 0
  let activeCloudStatusCheck: Promise<boolean> | null = null
  let refreshRequestId = 0
  let activeRefresh: { key: string, promise: Promise<void> } | null = null

  function ensureLocalUserId(): string {
    const existing = localUserId.value.trim()
    if (existing)
      return existing

    const generated = `airi-local-${nanoid(12)}`
    localUserId.value = generated
    return generated
  }

  function getLocalAdapter(): ComposioBackendAdapter | null {
    const key = localApiKey.value.trim()
    if (!key)
      return null

    const baseUrl = localBaseUrl.value.trim() || DEFAULT_COMPOSIO_BASE_URL
    const userId = ensureLocalUserId()
    const cacheKey = `${key}|${baseUrl}|${userId}`

    if (localAdapterCache?.cacheKey === cacheKey)
      return localAdapterCache.adapter

    const adapter = createLocalComposioAdapter({ apiKey: key, baseUrl, userId })
    localAdapterCache = { cacheKey, adapter }
    return adapter
  }

  const hasLocalConfig = computed(() => localApiKey.value.trim().length > 0)
  const hasCloudConfig = computed(() => authStore.isAuthenticated && cloudAvailable.value)
  const configured = computed(() => enabled.value && (hasCloudConfig.value || hasLocalConfig.value))

  const mergedCatalog = computed(() => mergeComposioToolkits(
    hasCloudConfig.value ? cloudToolkits.value : [],
    hasLocalConfig.value ? localToolkits.value : [],
    {
      preferredSource: hasCloudConfig.value ? preferredSource.value : 'local',
      toolkitSourceOverrides: toolkitSourceOverrides.value,
      disabledToolkits: disabledToolkits.value,
      cloudAvailable: hasCloudConfig.value,
    },
  ))

  const toolkits = computed(() => mergedCatalog.value.toolkits)
  const migrationCandidates = computed(() => mergedCatalog.value.migrationCandidates)
  const connectedToolkits = computed(() => toolkits.value.filter(item => item.activeSource !== null))
  const activeToolkitsForAgent = computed(() => toolkits.value.filter(item => item.enabledForAgent))

  // Mount the Composio system-prompt contract iff Composio tools are mounted.
  watch(configured, (isConfigured) => {
    if (isConfigured)
      toolsetPromptsStore.registerToolsetPrompts('composio', [{ id: 'composio', content: COMPOSIO_TOOLSET_PROMPT }])
    else
      toolsetPromptsStore.clearToolsetPrompts('composio')
  }, { immediate: true })

  function snapshotSettings(): ComposioSyncedSettings {
    return {
      enabled: enabled.value,
      preferredSource: preferredSource.value,
      toolkitSourceOverrides: { ...toolkitSourceOverrides.value },
      disabledToolkits: [...disabledToolkits.value],
      localApiKey: localApiKey.value.trim() || undefined,
      localBaseUrl: localBaseUrl.value.trim() || undefined,
      localUserId: localUserId.value.trim() || undefined,
    }
  }

  function isSyncActive(): boolean {
    return authStore.isAuthenticated && syncPreferences.isEnabled('composio')
  }

  async function pushSettingsNow(): Promise<void> {
    if (!isSyncActive() || applyingRemoteSync)
      return

    syncing.value = true
    try {
      const saved = await cloudClient.upsertSettings(snapshotSettings())
      if (saved.updatedAt)
        settingsUpdatedAt.value = saved.updatedAt
    }
    catch (err) {
      cloudError.value = errorMessageFrom(err) ?? 'Failed to sync Composio settings'
    }
    finally {
      syncing.value = false
    }
  }

  const scheduleSettingsPush = useDebounceFn(() => {
    void pushSettingsNow()
  }, SYNC_PUSH_DEBOUNCE_MS)

  function markLocalSettingsMutated() {
    if (applyingRemoteSync)
      return
    settingsUpdatedAt.value = new Date().toISOString()
    scheduleSettingsPush()
  }

  async function syncSettingsFromCloud(): Promise<void> {
    if (!isSyncActive())
      return

    syncing.value = true
    try {
      const remote = await cloudClient.getSettings()
      const merged = mergeComposioSettingsSync(
        {
          settings: snapshotSettings(),
          updatedAt: settingsUpdatedAt.value,
        },
        remote.settings ? { settings: remote.settings, updatedAt: remote.updatedAt } : null,
      )

      applyingRemoteSync = true
      try {
        enabled.value = merged.enabled
        preferredSource.value = merged.preferredSource
        toolkitSourceOverrides.value = merged.toolkitSourceOverrides
        disabledToolkits.value = merged.disabledToolkits
        if (merged.localApiKey !== undefined)
          localApiKey.value = merged.localApiKey
        if (merged.localBaseUrl !== undefined)
          localBaseUrl.value = merged.localBaseUrl
        if (merged.localUserId !== undefined)
          localUserId.value = merged.localUserId
        settingsUpdatedAt.value = remote.updatedAt ?? new Date().toISOString()
      }
      finally {
        applyingRemoteSync = false
      }

      // Push back merged settings when local had data that cloud did not yet hold.
      if (!remote.settings || JSON.stringify(remote.settings) !== JSON.stringify(merged)) {
        const saved = await cloudClient.upsertSettings(merged)
        if (saved.updatedAt)
          settingsUpdatedAt.value = saved.updatedAt
      }
    }
    catch (err) {
      cloudError.value = errorMessageFrom(err) ?? 'Failed to load synced Composio settings'
    }
    finally {
      syncing.value = false
    }
  }

  async function checkCloudAvailability(): Promise<boolean> {
    if (!authStore.isAuthenticated) {
      cloudStatusRequestId += 1
      activeCloudStatusCheck = null
      cloudAvailable.value = false
      cloudChecked.value = true
      cloudToolkits.value = []
      return false
    }

    if (activeCloudStatusCheck)
      return await activeCloudStatusCheck

    const requestId = ++cloudStatusRequestId
    const promise = (async () => {
      try {
        const status = await cloudClient.getStatus()
        // Ignore stale responses after sign-out or reset.
        if (requestId !== cloudStatusRequestId || !authStore.isAuthenticated)
          return cloudAvailable.value
        cloudAvailable.value = status.available
        cloudChecked.value = true
        return status.available
      }
      catch (err) {
        if (requestId !== cloudStatusRequestId || !authStore.isAuthenticated)
          return cloudAvailable.value
        cloudAvailable.value = false
        cloudChecked.value = true
        cloudError.value = errorMessageFrom(err) ?? 'Failed to check AIRI Cloud Composio status'
        return false
      }
      finally {
        if (requestId === cloudStatusRequestId)
          activeCloudStatusCheck = null
      }
    })()

    activeCloudStatusCheck = promise
    return await promise
  }

  async function refreshToolkits(options: { search?: string, connectedOnly?: boolean } = {}): Promise<void> {
    const refreshKey = JSON.stringify([
      options.search?.trim() ?? '',
      options.connectedOnly ?? false,
      hasCloudConfig.value,
      localApiKey.value.trim(),
      localBaseUrl.value.trim(),
    ])
    if (activeRefresh && activeRefresh.key === refreshKey)
      return await activeRefresh.promise

    const requestId = ++refreshRequestId
    const run = (async () => {
      loading.value = true
      error.value = null
      cloudError.value = null
      localError.value = null

      try {
        if (authStore.isAuthenticated && !cloudChecked.value)
          await checkCloudAvailability()

        const tasks: Promise<void>[] = []

        if (hasCloudConfig.value) {
          tasks.push(
            cloudClient.listToolkits({
              search: options.search,
              connectedOnly: options.connectedOnly,
              limit: DEFAULT_TOOLKIT_LIMIT,
            }).then((res) => {
              if (requestId === refreshRequestId)
                cloudToolkits.value = res.records
            }).catch((err) => {
              if (requestId === refreshRequestId)
                cloudError.value = errorMessageFrom(err) ?? 'Failed to load AIRI Cloud apps'
            }),
          )
        }
        else {
          cloudToolkits.value = []
        }

        const localAdapter = getLocalAdapter()
        if (localAdapter) {
          tasks.push(
            localAdapter.listToolkits({
              search: options.search,
              connectedOnly: options.connectedOnly,
              limit: DEFAULT_TOOLKIT_LIMIT,
            }).then((res) => {
              if (requestId === refreshRequestId)
                localToolkits.value = res.records
            }).catch((err) => {
              if (requestId === refreshRequestId)
                localError.value = errorMessageFrom(err) ?? 'Failed to load local BYOK apps'
            }),
          )
        }
        else {
          localToolkits.value = []
        }

        await Promise.all(tasks)

        if (requestId !== refreshRequestId)
          return

        if (cloudError.value && localError.value)
          error.value = cloudError.value
        else if (cloudError.value && !hasLocalConfig.value)
          error.value = cloudError.value
        else if (localError.value && !hasCloudConfig.value)
          error.value = localError.value
      }
      finally {
        if (requestId === refreshRequestId) {
          loading.value = false
          activeRefresh = null
        }
      }
    })()

    activeRefresh = { key: refreshKey, promise: run }
    return await run
  }

  async function connectToolkit(
    slug: string,
    source: ComposioSource,
    callbackUrl?: string,
  ): Promise<ComposioInitiateConnectionResponse> {
    const normalized = normalizeToolkitSlug(slug)
    busyToolkits.value = { ...busyToolkits.value, [normalized]: true }
    error.value = null

    try {
      const adapter = source === 'cloud'
        ? (hasCloudConfig.value ? cloudClient : null)
        : getLocalAdapter()

      if (!adapter) {
        throw new Error(source === 'cloud'
          ? 'AIRI Cloud Composio is not available. Sign in first.'
          : 'Local Composio API key is not configured.')
      }

      return await adapter.initiateConnection(normalized, callbackUrl)
    }
    catch (err) {
      error.value = errorMessageFrom(err) ?? 'Failed to start app connection'
      throw err
    }
    finally {
      const next = { ...busyToolkits.value }
      delete next[normalized]
      busyToolkits.value = next
    }
  }

  async function disconnectToolkit(slug: string, source: ComposioSource): Promise<void> {
    const normalized = normalizeToolkitSlug(slug)
    const entry = toolkits.value.find(item => item.slug === normalized)
    const connectedAccountId = source === 'cloud'
      ? entry?.cloud?.connectedAccountId
      : entry?.local?.connectedAccountId

    if (!connectedAccountId)
      return

    busyToolkits.value = { ...busyToolkits.value, [normalized]: true }
    error.value = null

    try {
      const adapter = source === 'cloud'
        ? (hasCloudConfig.value ? cloudClient : null)
        : getLocalAdapter()

      if (!adapter)
        return

      await adapter.disconnectAccount(connectedAccountId)
      await refreshToolkits()
    }
    catch (err) {
      error.value = errorMessageFrom(err) ?? 'Failed to disconnect app'
      throw err
    }
    finally {
      const next = { ...busyToolkits.value }
      delete next[normalized]
      busyToolkits.value = next
    }
  }

  async function migrateToolkitToCloud(slug: string, callbackUrl?: string): Promise<ComposioInitiateConnectionResponse> {
    const normalized = normalizeToolkitSlug(slug)
    const link = await connectToolkit(normalized, 'cloud', callbackUrl)
    setToolkitSourceOverride(normalized, 'cloud')
    return link
  }

  function setToolkitSourceOverride(slug: string, source: ComposioSource | null) {
    const normalized = normalizeToolkitSlug(slug)
    const next = { ...toolkitSourceOverrides.value }
    if (source === null)
      delete next[normalized]
    else
      next[normalized] = source

    toolkitSourceOverrides.value = next
    markLocalSettingsMutated()
  }

  function toggleToolkitDisabled(slug: string, nextDisabled?: boolean) {
    const normalized = normalizeToolkitSlug(slug)
    const set = new Set(disabledToolkits.value.map(normalizeToolkitSlug))
    const shouldDisable = nextDisabled ?? !set.has(normalized)

    if (shouldDisable)
      set.add(normalized)
    else
      set.delete(normalized)

    disabledToolkits.value = [...set].sort()
    markLocalSettingsMutated()
  }

  function resolveSourceForToolkit(toolkitSlug: string | null): ComposioSource {
    if (toolkitSlug) {
      const normalized = normalizeToolkitSlug(toolkitSlug)
      const entry = toolkits.value.find(item => item.slug === normalized)
      if (entry?.disabled)
        throw new Error(`Toolkit "${normalized}" is disabled in Composio settings.`)
      if (entry?.activeSource)
        return entry.activeSource

      const override = toolkitSourceOverrides.value[normalized]
      if (override === 'cloud' && hasCloudConfig.value)
        return 'cloud'
      if (override === 'local' && hasLocalConfig.value)
        return 'local'
    }

    if (preferredSource.value === 'cloud' && hasCloudConfig.value)
      return 'cloud'
    if (preferredSource.value === 'local' && hasLocalConfig.value)
      return 'local'
    if (hasCloudConfig.value)
      return 'cloud'
    if (hasLocalConfig.value)
      return 'local'

    throw new Error('No Composio source is configured.')
  }

  function getAdapterForSource(source: ComposioSource): ComposioBackendAdapter {
    if (source === 'cloud') {
      if (!hasCloudConfig.value)
        throw new Error('AIRI Cloud Composio is unavailable.')
      return cloudClient
    }

    const local = getLocalAdapter()
    if (!local)
      throw new Error('Local Composio API key is not configured.')
    return local
  }

  async function searchTools(
    params: { query: string, toolkits?: string[] },
    signal?: AbortSignal,
  ): Promise<ComposioSearchToolsResponse> {
    const disabledSet = new Set(disabledToolkits.value.map(normalizeToolkitSlug))
    const requested = params.toolkits?.map(normalizeToolkitSlug).filter(slug => !disabledSet.has(slug))

    // Partition explicitly requested toolkits by their single resolved activeSource
    // so the same toolkit is never queried on both cloud and local.
    const cloudRequested: string[] = []
    const localRequested: string[] = []

    if (requested?.length) {
      for (const slug of requested) {
        const source = resolveSourceForToolkit(slug)
        if (source === 'cloud')
          cloudRequested.push(slug)
        else
          localRequested.push(slug)
      }
    }
    else {
      for (const item of activeToolkitsForAgent.value) {
        if (item.activeSource === 'cloud')
          cloudRequested.push(item.slug)
        else if (item.activeSource === 'local')
          localRequested.push(item.slug)
      }
    }

    const sourcesToQuery: Array<{ source: ComposioSource, toolkits?: string[] }> = []
    if (cloudRequested.length > 0 && hasCloudConfig.value)
      sourcesToQuery.push({ source: 'cloud', toolkits: cloudRequested })
    if (localRequested.length > 0 && hasLocalConfig.value)
      sourcesToQuery.push({ source: 'local', toolkits: localRequested })

    // Fall back to searching the preferred active source when the toolkit cache has not loaded yet.
    if (sourcesToQuery.length === 0) {
      const fallback = resolveSourceForToolkit(null)
      sourcesToQuery.push({ source: fallback, toolkits: requested })
    }

    const responses = await Promise.all(sourcesToQuery.map(async ({ source, toolkits: scoped }) => ({
      source,
      response: await getAdapterForSource(source).searchTools({
        query: params.query,
        toolkits: scoped,
      }, signal),
    })))

    const seenTools = new Map<string, ComposioDiscoveredTool>()
    const seenStatuses = new Map<string, { toolkit: string, hasActiveConnection: boolean, statusMessage: string }>()
    const guidance = new Set<string>()
    const errors: string[] = []

    for (const { source, response } of responses) {
      if (response.error)
        errors.push(response.error)

      for (const tool of response.tools) {
        const toolkitSlug = normalizeToolkitSlug(tool.toolkit)
        if (disabledSet.has(toolkitSlug))
          continue

        const owner = toolkits.value.find(item => item.slug === toolkitSlug)
        if (owner?.activeSource && owner.activeSource !== source)
          continue

        if (!seenTools.has(tool.toolSlug)) {
          seenTools.set(tool.toolSlug, { ...tool, toolkit: toolkitSlug })
          discoveredToolToolkit.set(tool.toolSlug, toolkitSlug)
        }
      }

      for (const status of response.toolkitStatuses) {
        const toolkitSlug = normalizeToolkitSlug(status.toolkit)
        if (!seenStatuses.has(toolkitSlug))
          seenStatuses.set(toolkitSlug, { ...status, toolkit: toolkitSlug })
      }

      for (const tip of response.guidance)
        guidance.add(tip)
    }

    return {
      success: responses.some(item => item.response.success),
      error: errors.length > 0 ? errors.join('; ') : null,
      tools: [...seenTools.values()],
      toolkitStatuses: [...seenStatuses.values()],
      guidance: [...guidance],
    }
  }

  async function executeTool(
    params: { toolSlug: string, toolkit?: string | null, arguments: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<ComposioExecuteToolResponse> {
    const inferredToolkit = params.toolkit
      ? normalizeToolkitSlug(params.toolkit)
      : (discoveredToolToolkit.get(params.toolSlug) ?? inferToolkitFromToolSlug(params.toolSlug))

    const source = resolveSourceForToolkit(inferredToolkit)
    const adapter = getAdapterForSource(source)

    return await adapter.executeTool({
      toolSlug: params.toolSlug,
      arguments: params.arguments,
    }, signal)
  }

  async function listConnectedAppsForAgent(search?: string | null) {
    if (toolkits.value.length === 0 && (hasCloudConfig.value || hasLocalConfig.value))
      await refreshToolkits()

    const query = search?.trim().toLowerCase() ?? ''
    return activeToolkitsForAgent.value
      .filter(item => !query || item.slug.includes(query) || item.name.toLowerCase().includes(query))
      .map(item => ({
        slug: item.slug,
        name: item.name,
        activeSource: item.activeSource!,
      }))
  }

  watch(
    () => [authStore.isAuthenticated, syncPreferences.isEnabled('composio')] as const,
    async ([authenticated, syncEnabled]) => {
      if (!authenticated) {
        cloudStatusRequestId += 1
        activeCloudStatusCheck = null
        cloudAvailable.value = false
        cloudChecked.value = false
        cloudToolkits.value = []
        cloudError.value = null
        return
      }

      await checkCloudAvailability()
      if (syncEnabled)
        await syncSettingsFromCloud()
      if (enabled.value)
        await refreshToolkits()
    },
    { immediate: true },
  )

  watch([enabled, preferredSource, localApiKey, localBaseUrl], () => {
    markLocalSettingsMutated()
  })

  function resetState() {
    enabled.reset()
    preferredSource.reset()
    localApiKey.reset()
    localBaseUrl.reset()
    localUserId.reset()
    toolkitSourceOverrides.reset()
    disabledToolkits.reset()
    settingsUpdatedAt.reset()
    cloudToolkits.value = []
    localToolkits.value = []
    error.value = null
    cloudError.value = null
    localError.value = null
    discoveredToolToolkit.clear()
    localAdapterCache = null
  }

  return {
    enabled,
    preferredSource,
    localApiKey,
    localBaseUrl,
    localUserId,
    toolkitSourceOverrides,
    disabledToolkits,
    cloudAvailable,
    cloudChecked,
    loading,
    syncing,
    error,
    cloudError,
    localError,
    busyToolkits,
    hasLocalConfig,
    hasCloudConfig,
    configured,
    toolkits,
    connectedToolkits,
    migrationCandidates,
    activeToolkitsForAgent,
    checkCloudAvailability,
    syncSettingsFromCloud,
    refreshToolkits,
    connectToolkit,
    disconnectToolkit,
    migrateToolkitToCloud,
    setToolkitSourceOverride,
    toggleToolkitDisabled,
    searchTools,
    executeTool,
    listConnectedAppsForAgent,
    resetState,
  }
})
