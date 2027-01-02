import { resetSettingsRuntimeCache, setProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'

import { WEB_SEARCH_TOOLSET_PROMPT } from '../../tools/web-search'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'
import { useWebSearchStore } from './web-search'

describe('useWebSearchStore', () => {
  beforeEach(() => {
    resetSettingsRuntimeCache()
    setActivePinia(createPinia())
  })

  describe('configured gate', () => {
    it('is false when disabled even with a key present', () => {
      const store = useWebSearchStore()
      store.enabled = false
      store.apiKey = 'tvly-key'
      expect(store.configured).toBe(false)
    })

    it('is false when enabled with an empty or whitespace-only key', () => {
      const store = useWebSearchStore()
      store.enabled = true

      store.apiKey = ''
      expect(store.configured).toBe(false)

      store.apiKey = '   \n\t'
      expect(store.configured).toBe(false)
    })

    it('is true when enabled with a non-empty key', () => {
      const store = useWebSearchStore()
      store.enabled = true
      store.apiKey = 'tvly-key'
      expect(store.configured).toBe(true)
    })
  })

  describe('service selection', () => {
    it('keeps the stored keys of Tavily and DeepSeek under their existing settings', () => {
      setProfileSettingValue('web-search.api-key', 'tavily-key')
      setProfileSettingValue('web-search.deepseek-api-key', 'deepseek-key')
      const store = useWebSearchStore()
      expect(store.apiKey).toBe('tavily-key')
      expect(store.apiKeyOf('tavily')).toBe('tavily-key')
      expect(store.apiKeyOf('deepseek')).toBe('deepseek-key')
    })

    it('reads a service id unknown to this client as the default service', () => {
      setProfileSettingValue('web-search.provider', 'future-search')
      const store = useWebSearchStore()
      store.enabled = true
      store.apiKey = 'tavily-key'
      expect(store.provider).toBe('tavily')
      expect(store.configured).toBe(true)
    })
  })

  describe('toolset-prompt watcher', () => {
    it('uses only the selected service key and updates prompt availability on switching', async () => {
      const store = useWebSearchStore()
      const prompts = useLlmToolsetPromptsStore()
      store.enabled = true
      store.apiKey = 'tavily-key'
      store.provider = 'deepseek'
      await nextTick()
      expect(store.configured).toBe(false)
      expect(prompts.activeToolsetPrompt).not.toContain(WEB_SEARCH_TOOLSET_PROMPT)

      store.activeApiKey = 'deepseek-key'
      await nextTick()
      expect(store.apiKeyOf('deepseek')).toBe('deepseek-key')
      expect(store.apiKey).toBe('tavily-key')
      expect(store.configured).toBe(true)
      expect(prompts.activeToolsetPrompt).toContain(WEB_SEARCH_TOOLSET_PROMPT)

      store.provider = 'tavily'
      expect(store.activeApiKey).toBe('tavily-key')
      store.activeApiKey = ''
      await nextTick()
      expect(store.configured).toBe(false)
      expect(store.apiKeyOf('deepseek')).toBe('deepseek-key')
      expect(prompts.activeToolsetPrompt).not.toContain(WEB_SEARCH_TOOLSET_PROMPT)
    })

    it('clears every key and disables search on reset', async () => {
      const store = useWebSearchStore()
      store.enabled = true
      store.apiKey = 'tavily-key'
      store.provider = 'deepseek'
      store.activeApiKey = 'deepseek-key'
      await nextTick()
      store.resetState()
      await nextTick()
      expect(store.enabled).toBe(false)
      expect(store.provider).toBe('tavily')
      expect(store.apiKey).toBe('')
      expect(store.apiKeyOf('deepseek')).toBe('')
      expect(store.configured).toBe(false)
      expect(useLlmToolsetPromptsStore().activeToolsetPrompt).not.toContain(WEB_SEARCH_TOOLSET_PROMPT)
    })

    it('registers the safety prompt when configured and clears it when not', async () => {
      const store = useWebSearchStore()
      const prompts = useLlmToolsetPromptsStore()

      // { immediate: true } runs the watcher on creation while unconfigured, so
      // the safety prompt must be absent until a key is set.
      expect(prompts.promptsByProvider['web-search']).toBeUndefined()
      expect(prompts.activeToolsetPrompt).not.toContain(WEB_SEARCH_TOOLSET_PROMPT)

      store.enabled = true
      store.apiKey = 'tvly-key'
      await nextTick()

      expect(prompts.promptsByProvider['web-search']).toBeDefined()
      expect(prompts.activeToolsetPrompt).toContain(WEB_SEARCH_TOOLSET_PROMPT)

      // Disabling the module must remove the paired prompt so the model is never
      // told about a tool it can no longer call.
      store.enabled = false
      await nextTick()

      expect(prompts.promptsByProvider['web-search']).toBeUndefined()
      expect(prompts.activeToolsetPrompt).not.toContain(WEB_SEARCH_TOOLSET_PROMPT)
    })
  })
})
