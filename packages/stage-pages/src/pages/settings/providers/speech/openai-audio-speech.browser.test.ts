import en from '@proj-airi/i18n/locales/en'

import { PiniaColada } from '@pinia/colada'
import { seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { setupSynced } from '@proj-airi/stage-ui/libs/pinia'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import OpenAISpeechPage from './openai-audio-speech.vue'

import 'virtual:uno.css'

const providerId = 'openai-audio-speech'

describe('openai speech settings page', () => {
  let pinia: ReturnType<typeof createPinia>
  let synced: ReturnType<typeof setupSynced>

  beforeEach(() => {
    // The apps synchronize the stores between windows, and the plugin rejects an action result that it cannot clone.
    synced = setupSynced({ profileId: crypto.randomUUID() })
    pinia = createPinia().use(synced.pinia)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    })))
  })

  afterEach(() => {
    cleanup()
    disposePinia(pinia)
    vi.unstubAllGlobals()
  })

  async function renderPage() {
    await page.viewport(1100, 1100)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    return await render(OpenAISpeechPage, {
      global: {
        plugins: [synced.vue, pinia, PiniaColada, router, createI18n({ legacy: false, locale: 'en', messages: { en } })],
        directives: { motion: {} },
      },
    })
  }

  function seedProvider(config: Record<string, unknown>) {
    seedProfileSetting('providers.configured', {
      [providerId]: { id: providerId, definitionId: providerId, config, status: 'unconfigured', configuredBy: 'user' },
    })
  }

  function moduleSpeechProviderIds() {
    return useProviderStore(pinia).moduleSpeechProvidersMetadata.map(provider => provider.id)
  }

  // https://github.com/moeru-ai/airi/issues/2447
  //
  // ROOT CAUSE:
  //
  // The page loaded the catalogs before the provider record existed, and the
  // provider threw on the missing API key. Both lists stayed empty until the
  // user opened the page again.
  //
  // We fixed this by creating the record first and accepting a missing key.
  it('loads models and voices on a fresh profile and enables Test Voice after a key is entered (Issue #2447)', async () => {
    const screen = await renderPage()

    await screen.getByRole('combobox', { name: /model/i }).click()
    await expect.element(screen.getByRole('option', { name: 'TTS-1-HD' })).toBeVisible()
    await screen.getByRole('option', { name: 'GPT-4o Mini TTS', exact: true }).click()

    const voice = screen.getByRole('combobox', { name: /Select preferred voice/ })
    await expect.element(voice).toHaveValue('Alloy')
    const testVoice = screen.getByRole('button', { name: 'Test Voice', exact: true })
    await expect.element(testVoice).toBeDisabled()

    await screen.getByPlaceholder('API Key').fill('issue-2447-test-key')

    await expect.element(testVoice, { timeout: 4000 }).toBeEnabled()
    await expect.poll(() => useProviderConfigStore(pinia).getProvider(providerId)?.status, { timeout: 4000 }).toBe('configured')
    await expect.element(screen.getByText('Provider is ready'), { timeout: 4000 }).toBeVisible()
  })

  // https://github.com/moeru-ai/airi/issues/2447
  //
  // ROOT CAUSE:
  //
  // The config check rejected a base URL without a trailing slash, although the
  // provider adds the slash itself. Test Voice worked, but the provider stayed
  // `invalid` and the speech module did not list it.
  //
  // We fixed this by removing the slash rule from the check.
  it('configures a local base URL without a trailing slash (Issue #2447)', async () => {
    seedProvider({ baseUrl: 'http://localhost:8000/v1' })
    const screen = await renderPage()

    await screen.getByPlaceholder('API Key').fill('issue-2447-test-key')

    await expect.poll(() => useProviderConfigStore(pinia).getProvider(providerId)?.status, { timeout: 4000 }).toBe('configured')
    await expect.poll(moduleSpeechProviderIds, { timeout: 4000 }).toContain(providerId)
    await expect.element(screen.getByText('Provider is ready'), { timeout: 4000 }).toBeVisible()

    await screen.getByRole('button', { name: 'Test Voice', exact: true }).click()

    await expect.poll(() => vi.mocked(globalThis.fetch).mock.calls.map(([input]) => input instanceof Request ? input.url : String(input)))
      .toContain('http://localhost:8000/v1/audio/speech')
  })

  // https://github.com/moeru-ai/airi/issues/2447
  it('shows why a saved base URL is invalid (Issue #2447)', async () => {
    seedProvider({ apiKey: 'issue-2447-test-key', baseUrl: 'localhost:8000/v1' })
    const screen = await renderPage()

    await expect.element(screen.getByText('Provider check failed'), { timeout: 4000 }).toBeVisible()
    await expect.element(screen.getByText('Enter a full base URL that starts with http:// or https://.')).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Continue anyway', exact: true })).toBeVisible()
    expect(moduleSpeechProviderIds()).not.toContain(providerId)
  })
})
