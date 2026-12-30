import { createPinia } from 'pinia'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, defineComponent } from 'vue'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import { useProviderConfigStore } from '../stores/providers/config'
import { useProviderValidation } from './use-provider-validation'

type ProviderValidation = ReturnType<typeof useProviderValidation>

const providerId = 'openai-audio-speech'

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
  app.mount(document.createElement('div'))

  if (!holder.validation)
    throw new Error('Expected the provider validation composable to initialize')

  return { validation: holder.validation, configStore, unmount: () => app.unmount() }
}

describe('useProviderValidation', () => {
  afterEach(() => {
    localStorage.clear()
  })

  // https://github.com/moeru-ai/airi/pull/3973
  //
  // ROOT CAUSE:
  //
  // `forceValid` sets `isValid` without a check. The OpenAI speech page showed
  // "Configuration check passed" for a base URL that the check rejected.
  //
  // We fixed this by marking the override with `isForcedValid`. The page shows
  // the success alert only when a check passed.
  it('marks a forced override until a later check passes', async () => {
    const { validation, configStore, unmount } = mountProviderValidation({ apiKey: 'test-key', baseUrl: 'localhost:8000/v1' })

    try {
      // The first edit starts a check after the provider metadata loads.
      await expect.poll(() => validation.providerMetadata.value).toBeDefined()
      validation.baseUrl.value = 'localhost:9000/v1'
      await expect.poll(() => validation.validationMessage.value, { timeout: 5000 }).not.toBe('')
      expect(validation.isValid.value).toBe(false)

      validation.forceValid()

      expect(validation.isValid.value).toBe(true)
      expect(validation.isForcedValid.value).toBe(true)
      await expect.poll(() => configStore.getProvider(providerId)?.status).toBe('configured')

      validation.baseUrl.value = 'http://localhost:9000/v1'

      await expect.poll(() => validation.isForcedValid.value, { timeout: 5000 }).toBe(false)
      await expect.poll(() => validation.isValid.value && validation.isValidating.value === 0, { timeout: 5000 }).toBe(true)
    }
    finally {
      unmount()
    }
  })
})
