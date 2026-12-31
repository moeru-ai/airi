import { createPinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import { createRenderer, defineComponent, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import { useProviderConfigStore } from '../stores/providers/config'
import { useProviderValidation } from './use-provider-validation'

type ProviderValidation = ReturnType<typeof useProviderValidation>

const providerId = 'openai-audio-speech'

// The composable needs a component instance, but no DOM. This renderer creates empty nodes.
const { createApp } = createRenderer<object, object>({
  createComment: () => ({}),
  createElement: () => ({}),
  createText: () => ({}),
  insert: () => {},
  nextSibling: () => null,
  parentNode: () => null,
  patchProp: () => {},
  remove: () => {},
  setElementText: () => {},
  setText: () => {},
})

function mountProviderValidation(config: Record<string, unknown>) {
  const holder: { validation?: ProviderValidation } = {}
  const pinia = createPinia()
  const app = createApp(defineComponent({
    setup() {
      holder.validation = useProviderValidation(providerId)
      return () => null
    },
  }))
  app.use(pinia)
  app.use(createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false, messages: { en: {} } }))
  app.use(createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }] }))

  const configStore = useProviderConfigStore(pinia)
  configStore.ensureProvider(providerId, providerId, config)
  app.mount({})

  if (!holder.validation)
    throw new Error('Expected the provider validation composable to initialize')

  return { validation: holder.validation, configStore, unmount: () => app.unmount() }
}

describe('useProviderValidation', () => {
  // https://github.com/moeru-ai/airi/pull/3973#discussion_r5098499776
  //
  // ROOT CAUSE:
  //
  // The check of an edit starts after a debounce. `isValid` kept the result of
  // the old config, so the page showed "Configuration check passed" for the
  // value that the user typed.
  //
  // We fixed this by clearing `isCheckPassed` until the check of the edit ends.
  it('does not report a passed check while an edit waits for its check', async () => {
    const { validation, unmount } = mountProviderValidation({ apiKey: 'test-key', baseUrl: 'http://localhost:8000/v1' })

    try {
      await vi.waitFor(() => expect(validation.providerMetadata.value).toBeDefined())
      validation.baseUrl.value = 'http://localhost:9000/v1'
      await vi.waitFor(() => expect(validation.isCheckPassed.value).toBe(true), { timeout: 5000 })

      validation.baseUrl.value = 'localhost:9000/v1'
      await nextTick()

      expect(validation.isCheckPassed.value).toBe(false)
      await vi.waitFor(() => expect(validation.validationMessage.value).not.toBe(''), { timeout: 5000 })
      expect(validation.isCheckPassed.value).toBe(false)
    }
    finally {
      unmount()
    }
  })

  // https://github.com/moeru-ai/airi/pull/3973
  //
  // ROOT CAUSE:
  //
  // `forceValid` sets `isValid` without a check. The OpenAI speech page showed
  // "Configuration check passed" for a base URL that the check rejected.
  //
  // We fixed this by keeping `isCheckPassed` false for an override.
  it('does not report a passed check for a forced override', async () => {
    const { validation, configStore, unmount } = mountProviderValidation({ apiKey: 'test-key', baseUrl: 'localhost:8000/v1' })

    try {
      await vi.waitFor(() => expect(validation.providerMetadata.value).toBeDefined())
      validation.baseUrl.value = 'localhost:9000/v1'
      await vi.waitFor(() => expect(validation.validationMessage.value).not.toBe(''), { timeout: 5000 })

      validation.forceValid()

      expect(validation.isValid.value).toBe(true)
      expect(validation.isCheckPassed.value).toBe(false)
      await vi.waitFor(() => expect(configStore.getProvider(providerId)?.status).toBe('configured'))

      validation.baseUrl.value = 'http://localhost:9000/v1'

      await vi.waitFor(() => expect(validation.isCheckPassed.value).toBe(true), { timeout: 5000 })
    }
    finally {
      unmount()
    }
  })

  // https://github.com/moeru-ai/airi/pull/3973
  //
  // ROOT CAUSE:
  //
  // After a failed check, `isValid` and `validationMessage` kept the old error
  // while the next edit waited for its debounce.
  //
  // We fixed this by reporting failures through `isCheckFailed`, which clears
  // while an edit is pending.
  it('does not report a failed check while an edit waits for its check', async () => {
    const { validation, unmount } = mountProviderValidation({ apiKey: 'test-key', baseUrl: 'localhost:8000/v1' })

    try {
      await vi.waitFor(() => expect(validation.providerMetadata.value).toBeDefined())
      validation.baseUrl.value = 'localhost:9000/v1'
      await vi.waitFor(() => expect(validation.isCheckFailed.value).toBe(true), { timeout: 5000 })

      validation.baseUrl.value = 'http://localhost:9000/v1'
      await nextTick()

      expect(validation.isCheckFailed.value).toBe(false)
      await vi.waitFor(() => expect(validation.isCheckPassed.value).toBe(true), { timeout: 5000 })
    }
    finally {
      unmount()
    }
  })
})
