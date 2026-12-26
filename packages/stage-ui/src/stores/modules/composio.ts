import type { ExecutableTool } from '@xsai/text'

import type {
  ComposioExecuteToolResponse,
  ComposioInitiateConnectionResponse,
  ComposioSearchToolsResponse,
  ComposioToolkitRecord,
} from '../../services/composio'

import { errorMessageFrom } from '@moeru/std'
import { defineStore, getActivePinia } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import { client } from '../../composables/api'
import { COMPOSIO_FLAG } from '../../libs/feature-flags'
import { createCloudComposioClient, normalizeToolkitSlug } from '../../services/composio'
import {
  COMPOSIO_CONNECT_GUIDANCE_PROMPT,
  COMPOSIO_TOOLSET_PROMPT,
  createComposioConnectTool,
  createComposioTools,
} from '../../tools/composio'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'
import { useAuthStore } from '../auth'
import { useFeatureFlagsStore } from '../feature-flags'

const DEFAULT_TOOLKIT_LIMIT = 40

/**
 * Signed-in AIRI Cloud Composio module store.
 *
 * Gated behind {@link COMPOSIO_FLAG}. Composio Cloud is the single source of
 * truth for connected apps, so the integration activates automatically once
 * the user is signed in and has at least one connected app.
 */
export const useComposioStore = defineStore('composio', () => {
  const authStore = useAuthStore()
  const featureFlagsStore = useFeatureFlagsStore()
  const toolsetPromptsStore = useLlmToolsetPromptsStore()

  const available = ref<boolean>(false)
  const checked = ref<boolean>(false)
  const loaded = ref<boolean>(false)
  const loading = ref<boolean>(false)
  const error = ref<string | null>(null)
  const toolkits = shallowRef<ComposioToolkitRecord[]>([])
  const busyToolkits = ref<Record<string, boolean>>({})

  const cloudClient = createCloudComposioClient(client)
  let statusRequestId = 0
  let activeStatusCheck: Promise<boolean> | null = null
  let refreshRequestId = 0
  let activeRefresh: { key: string, promise: Promise<void> } | null = null

  const featureEnabled = computed(() => featureFlagsStore.isEnabled(COMPOSIO_FLAG.key))
  const canUseCloud = computed(() => featureEnabled.value && authStore.isAuthenticated)
  const serviceReady = computed(() => canUseCloud.value && available.value)
  const connectedToolkits = computed(() => toolkits.value.filter(item => item.isConnected))
  const configured = computed(() => serviceReady.value && connectedToolkits.value.length > 0)

  // Mount full toolset prompt once apps are connected, or lightweight connection guidance while ready with 0 apps.
  watch([serviceReady, configured], ([isReady, isConfigured]) => {
    if (isConfigured)
      toolsetPromptsStore.registerToolsetPrompts('composio', [{ id: 'composio', content: COMPOSIO_TOOLSET_PROMPT }])
    else if (isReady)
      toolsetPromptsStore.registerToolsetPrompts('composio', [{ id: 'composio', content: COMPOSIO_CONNECT_GUIDANCE_PROMPT }])
    else
      toolsetPromptsStore.clearToolsetPrompts('composio')
  }, { immediate: true })

  function clearRuntimeState() {
    statusRequestId += 1
    activeStatusCheck = null
    refreshRequestId += 1
    activeRefresh = null
    available.value = false
    checked.value = false
    loaded.value = false
    loading.value = false
    error.value = null
    toolkits.value = []
    busyToolkits.value = {}
  }

  async function checkAvailability(): Promise<boolean> {
    if (!canUseCloud.value) {
      clearRuntimeState()
      return false
    }

    if (activeStatusCheck)
      return await activeStatusCheck

    const requestId = ++statusRequestId
    const promise = (async () => {
      try {
        const status = await cloudClient.getStatus()
        if (requestId !== statusRequestId || !canUseCloud.value)
          return available.value
        available.value = status.available
        checked.value = true
        return status.available
      }
      catch (err) {
        if (requestId !== statusRequestId || !canUseCloud.value)
          return available.value
        available.value = false
        checked.value = true
        error.value = errorMessageFrom(err) ?? 'Failed to check Composio availability'
        return false
      }
      finally {
        if (requestId === statusRequestId)
          activeStatusCheck = null
      }
    })()

    activeStatusCheck = promise
    return await promise
  }

  async function refreshToolkits(options: { search?: string, connectedOnly?: boolean } = {}): Promise<void> {
    if (!canUseCloud.value) {
      clearRuntimeState()
      return
    }

    const refreshKey = JSON.stringify([
      options.search?.trim() ?? '',
      options.connectedOnly ?? false,
    ])
    if (activeRefresh && activeRefresh.key === refreshKey)
      return await activeRefresh.promise

    const requestId = ++refreshRequestId
    const promise = (async () => {
      loading.value = true
      error.value = null

      try {
        const isAvailable = checked.value ? available.value : await checkAvailability()
        if (requestId !== refreshRequestId || !canUseCloud.value)
          return

        if (!isAvailable) {
          toolkits.value = []
          loaded.value = true
          return
        }

        const res = await cloudClient.listToolkits({
          search: options.search,
          connectedOnly: options.connectedOnly,
          limit: DEFAULT_TOOLKIT_LIMIT,
        })
        if (requestId !== refreshRequestId || !canUseCloud.value)
          return

        toolkits.value = res.records
        loaded.value = true
      }
      catch (err) {
        if (requestId !== refreshRequestId || !canUseCloud.value)
          return
        error.value = errorMessageFrom(err) ?? 'Failed to load Composio apps'
      }
      finally {
        if (requestId === refreshRequestId) {
          loading.value = false
          activeRefresh = null
        }
      }
    })()

    activeRefresh = { key: refreshKey, promise }
    return await promise
  }

  async function ensureLoaded(): Promise<void> {
    if (!canUseCloud.value || loaded.value)
      return
    await refreshToolkits()
  }

  function setBusy(slug: string, busy: boolean) {
    if (busy) {
      busyToolkits.value = { ...busyToolkits.value, [slug]: true }
    }
    else {
      const next = { ...busyToolkits.value }
      delete next[slug]
      busyToolkits.value = next
    }
  }

  async function connectToolkit(slug: string, callbackUrl?: string): Promise<ComposioInitiateConnectionResponse> {
    const normalized = normalizeToolkitSlug(slug)
    if (!canUseCloud.value || !available.value)
      throw new Error('Composio is not available for this account')

    setBusy(normalized, true)
    error.value = null
    try {
      return await cloudClient.initiateConnection(normalized, callbackUrl)
    }
    catch (err) {
      error.value = errorMessageFrom(err) ?? `Failed to connect ${normalized}`
      throw err
    }
    finally {
      setBusy(normalized, false)
    }
  }

  async function disconnectToolkit(slug: string): Promise<void> {
    const normalized = normalizeToolkitSlug(slug)
    const toolkit = toolkits.value.find(item => item.slug === normalized)
    if (!toolkit?.connectedAccountId)
      return

    setBusy(normalized, true)
    error.value = null
    try {
      await cloudClient.disconnectAccount(toolkit.connectedAccountId)
      await refreshToolkits()
    }
    catch (err) {
      error.value = errorMessageFrom(err) ?? `Failed to disconnect ${normalized}`
      throw err
    }
    finally {
      setBusy(normalized, false)
    }
  }

  async function searchTools(
    params: { query: string, toolkits?: string[] },
    signal?: AbortSignal,
  ): Promise<ComposioSearchToolsResponse> {
    await ensureLoaded()
    if (!configured.value) {
      return {
        success: false,
        error: 'No Composio apps are connected. Connect an app in Settings > Modules > Composio.',
        tools: [],
        toolkitStatuses: [],
        guidance: [],
      }
    }

    const connectedSlugs = new Set(connectedToolkits.value.map(item => item.slug))
    const requested = params.toolkits?.length
      ? params.toolkits.map(normalizeToolkitSlug).filter(slug => connectedSlugs.has(slug))
      : [...connectedSlugs]

    if (requested.length === 0) {
      return {
        success: false,
        error: 'None of the requested apps are connected in Composio.',
        tools: [],
        toolkitStatuses: [],
        guidance: [],
      }
    }

    return await cloudClient.searchTools({ query: params.query, toolkits: requested }, signal)
  }

  async function executeTool(
    params: { toolSlug: string, arguments: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<ComposioExecuteToolResponse> {
    await ensureLoaded()
    if (!configured.value)
      throw new Error('No Composio apps are connected')

    return await cloudClient.executeTool(params, signal)
  }

  async function listConnectedAppsForAgent(search?: string | null) {
    await ensureLoaded()
    const query = search?.trim().toLowerCase() ?? ''
    return connectedToolkits.value
      .filter(item => !query || item.slug.includes(query) || item.name.toLowerCase().includes(query))
      .map(item => ({
        slug: item.slug,
        name: item.name,
      }))
  }

  async function findToolkitForAgent(slug: string) {
    await ensureLoaded()
    const normalized = normalizeToolkitSlug(slug)
    const match = toolkits.value.find(item => normalizeToolkitSlug(item.slug) === normalized)
    if (!match)
      return undefined
    return {
      slug: match.slug,
      name: match.name,
      isConnected: match.isConnected,
    }
  }

  async function resolveAgentTools(): Promise<ExecutableTool[]> {
    if (!canUseCloud.value)
      return []

    await ensureLoaded()
    if (!serviceReady.value)
      return []

    if (!configured.value) {
      return [await createComposioConnectTool({
        findToolkit: findToolkitForAgent,
      })]
    }

    return createComposioTools({
      listConnectedApps: listConnectedAppsForAgent,
      searchTools: async (params, signal) => {
        const result = await searchTools(params, signal)
        return {
          success: result.success,
          error: result.error,
          tools: result.tools,
          toolkitStatuses: result.toolkitStatuses,
          guidance: result.guidance,
        }
      },
      executeTool: async (params, signal) => {
        const result = await executeTool(params, signal)
        return {
          resultType: result.resultType,
          error: result.error,
          logId: result.logId,
          data: result.data,
        }
      },
      findToolkit: findToolkitForAgent,
    })
  }

  watch(
    canUseCloud,
    async (active) => {
      if (!active) {
        clearRuntimeState()
        return
      }

      await refreshToolkits()
    },
    { immediate: true },
  )

  return {
    featureEnabled,
    available,
    serviceReady,
    checked,
    loaded,
    loading,
    error,
    toolkits,
    connectedToolkits,
    busyToolkits,
    configured,
    checkAvailability,
    refreshToolkits,
    ensureLoaded,
    connectToolkit,
    disconnectToolkit,
    searchTools,
    executeTool,
    listConnectedAppsForAgent,
    findToolkitForAgent,
    resolveAgentTools,
    resetState: clearRuntimeState,
  }
})

/**
 * Resolves the Composio tools active for the current signed-in account.
 *
 * Checks authentication before reading feature flags or instantiating the
 * Composio store so signed-out sessions make zero network requests.
 */
export async function resolveActiveComposioTools(): Promise<ExecutableTool[]> {
  if (!getActivePinia())
    return []

  if (!useAuthStore().isAuthenticated || !useFeatureFlagsStore().isEnabled(COMPOSIO_FLAG.key))
    return []

  return useComposioStore().resolveAgentTools()
}
