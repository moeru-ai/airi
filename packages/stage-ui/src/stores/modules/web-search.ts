import type { WebSearchProvider } from '../../tools/web-search'

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, watch } from 'vue'

import { WEB_SEARCH_TOOLSET_PROMPT } from '../../tools/web-search'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'

// The settings that this module reads and writes.
defineProfileSetting('web-search', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('web-search', 'provider', { syncGroup: 'providers' })
defineProfileSetting('web-search', 'api-key', { syncGroup: 'providers', secret: true })
defineProfileSetting('web-search', 'deepseek-api-key', { syncGroup: 'providers', secret: true })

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
  const apiKey = useProfileSetting<string>('web-search.api-key', '')
  const provider = useProfileSetting<WebSearchProvider>('web-search.provider', 'tavily')
  const deepSeekApiKey = useProfileSetting<string>('web-search.deepseek-api-key', '')

  const activeApiKey = computed({
    get: () => provider.value === 'deepseek' ? deepSeekApiKey.value : apiKey.value,
    set: (value: string) => {
      if (provider.value === 'deepseek')
        deepSeekApiKey.value = value
      else
        apiKey.value = value
    },
  })
  const configured = computed(() => !isCustomProvidersDisabled() && enabled.value && activeApiKey.value.trim().length > 0)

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
    apiKey.reset()
    provider.reset()
    deepSeekApiKey.reset()
  }

  return {
    enabled,
    apiKey,
    provider,
    deepSeekApiKey,
    activeApiKey,
    configured,
    resetState,
  }
})
