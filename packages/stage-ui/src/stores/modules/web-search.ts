import type { WebSearchProvider } from '../../tools/web-search'

import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, watch } from 'vue'

import { DEFAULT_WEB_SEARCH_PROVIDER, WEB_SEARCH_TOOLSET_PROMPT, webSearchProviderIdOf, webSearchProviders } from '../../tools/web-search'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'

const providerIds = Object.keys(webSearchProviders) as WebSearchProvider[]

// The settings that this module reads and writes. Each service keeps its own key.
defineProfileSetting('web-search', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('web-search', 'provider', { syncGroup: 'providers' })
const apiKeySettingKeys = Object.fromEntries(providerIds.map(id => [
  id,
  defineProfileSetting('web-search', webSearchProviders[id].apiKeySetting, { syncGroup: 'providers', secret: true }),
])) as Record<WebSearchProvider, string>

/**
 * Device-local search credentials and tool-prompt lifecycle for the selected service.
 *
 * Renderer-only: unlike the messaging modules it does not broadcast to a backend
 * service, so there is no configurator channel here. The tool itself is mounted
 * by `resolveWebSearchTools` in `stores/ai/chat-llm/tool-resolver.ts`, gated on
 * {@link configured}; this store owns the paired system-prompt guidance so the
 * "web content is data, not instructions" rule is present exactly when the tool
 * is, and gone when it is not.
 */
export const useWebSearchStore = defineStore('web-search', () => {
  const toolsetPromptsStore = useLlmToolsetPromptsStore()

  const enabled = useProfileSetting<boolean>('web-search.enabled', false)
  const storedProvider = useProfileSetting<string>('web-search.provider', DEFAULT_WEB_SEARCH_PROVIDER)
  const apiKeyRefs = Object.fromEntries(providerIds.map(id => [id, useProfileSetting<string>(apiKeySettingKeys[id], '')])) as Record<WebSearchProvider, ReturnType<typeof useProfileSetting<string>>>

  /** The selected service. A stored id this client does not know selects the default service. */
  const provider = computed<WebSearchProvider>({
    get: () => webSearchProviderIdOf(storedProvider.value),
    set: (value) => {
      storedProvider.value = value
    },
  })

  /** The Tavily key. Module backup files store it as `apiKey`. */
  const apiKey = apiKeyRefs.tavily

  const activeApiKey = computed({
    get: () => apiKeyRefs[provider.value].value,
    set: (value: string) => {
      apiKeyRefs[provider.value].value = value
    },
  })
  const configured = computed(() => enabled.value && activeApiKey.value.trim().length > 0)

  /** The key that one service has stored, whether or not that service is selected. */
  function apiKeyOf(id: WebSearchProvider): string {
    return apiKeyRefs[id].value
  }

  // Keep the safety/when-to-search guidance mounted iff the tool is mounted.
  // Clauses must key off the same `configured` gate the tool does, never a raw
  // key read, so the model is never told about a tool it cannot call.
  watch(configured, (isConfigured) => {
    if (isConfigured)
      toolsetPromptsStore.registerToolsetPrompts('web-search', [{ id: 'web-search', content: WEB_SEARCH_TOOLSET_PROMPT }])
    else
      toolsetPromptsStore.clearToolsetPrompts('web-search')
  }, { immediate: true })

  function resetState() {
    enabled.reset()
    storedProvider.reset()
    for (const id of providerIds)
      apiKeyRefs[id].reset()
  }

  return {
    enabled,
    apiKey,
    provider,
    activeApiKey,
    configured,
    apiKeyOf,
    resetState,
  }
})
