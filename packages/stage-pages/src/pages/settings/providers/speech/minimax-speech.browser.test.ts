import en from '@proj-airi/i18n/locales/en'

import { PiniaColada } from '@pinia/colada'
import { getProfileSettingValue, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import MinimaxSpeechPage from './minimax-speech.vue'

import 'virtual:uno.css'

const providerId = 'minimax-speech'

/** The account catalog the stubbed `get_voice` endpoint returns. */
const voiceCatalog = {
  system_voice: [
    { voice_id: 'English_Graceful_Lady', voice_name: 'Graceful Lady' },
    { voice_id: 'Spanish_WiseScholar', voice_name: 'Wise Scholar' },
    { voice_id: 'Chinese (Mandarin)_News_Anchor', voice_name: 'News Anchor' },
  ],
  voice_cloning: [],
  voice_generation: [],
  base_resp: { status_code: 0, status_msg: 'success' },
}

const savedCredentials = { apiKey: 'saved-minimax-key', baseUrl: 'https://api.minimax.io' }

/** The profile setting that holds the providers of the user. */
const providersSettingKey = 'providers.configured'

function storeConfiguredProvider(config: Record<string, unknown>) {
  seedProfileSetting(providersSettingKey, {
    [providerId]: {
      id: providerId,
      definitionId: providerId,
      config,
      status: 'configured',
      configuredBy: 'user',
    },
  })
}

function storedProvider() {
  return getProfileSettingValue<Record<string, { config?: Record<string, unknown>, status?: string }>>(providersSettingKey)?.[providerId]
}

function storedConfig() {
  return storedProvider()?.config
}

async function renderPage(store: ReturnType<typeof createPinia>) {
  await page.viewport(1100, 1100)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  })
  await router.push('/')
  return await render(MinimaxSpeechPage, {
    global: {
      plugins: [store, PiniaColada, router, createI18n({ legacy: false, locale: 'en', messages: { en } })],
      directives: { motion: {} },
    },
  })
}

/**
 * The page checks the saved key 500 ms after mount, then loads the catalog.
 * The settings form also loads it on mount, so a loaded catalog does not mean
 * that the page load ended. A test must wait for it, or it runs on the next
 * test's Pinia. Call it before the render, so that no action is missed.
 */
function pageCatalogLoad(owner: ReturnType<typeof createPinia>) {
  let checked = false
  return new Promise<void>((resolve) => {
    owner.use(({ store: created }) => {
      created.$onAction(({ name, after }) => {
        if (created.$id === 'provider' && name === 'validateProviderConfig')
          checked = true
        if (created.$id === 'speech' && name === 'loadVoicesForProvider' && checked)
          after(() => resolve())
      })
    })
  })
}

/** The playground voice selector, addressed by its field description. */
function voiceSelector() {
  return page.getByRole('combobox', { name: /Select preferred voice/ })
}

/** The selector is a text input whose value holds the selected voice label. */
function voiceLabel(locator: ReturnType<typeof voiceSelector>) {
  return (locator.element() as HTMLInputElement).value
}

describe('minimax speech settings page', () => {
  const stores: Array<ReturnType<typeof createPinia>> = []
  let pinia: ReturnType<typeof createPinia>

  beforeEach(() => {
    stores.length = 0
    pinia = createPinia()
    stores.push(pinia)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify(voiceCatalog),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )))
  })

  afterEach(() => {
    cleanup()
    for (const store of stores)
      disposePinia(store)
    vi.unstubAllGlobals()
  })

  // The page must read the account catalog through the get_voice endpoint, so a
  // Spanish voice reaches the selector. A stored key must produce a populated
  // catalog without the user retyping it.
  //
  // This test does not reproduce the empty selector reported by the user. That
  // failure needs a real browser session.
  it('lists the account voices when the key is already saved', async () => {
    storeConfiguredProvider(savedCredentials)

    const loaded = pageCatalogLoad(pinia)
    await renderPage(pinia)

    await expect.poll(() => useSpeechStore(pinia).availableVoices[providerId]?.length, { timeout: 5000 })
      .toBeGreaterThan(0)
    await loaded

    const requestedUrls = vi.mocked(globalThis.fetch).mock.calls.map(call => String(call[0]))

    expect(requestedUrls.some(url => url.includes('/v1/get_voice'))).toBe(true)
  })

  // ROOT CAUSE:
  //
  // The settings page wrote the credentials but never validated them. The
  // status stayed `unconfigured`, and the module filter dropped the provider.
  //
  // The user edit is the explicit validation trigger. The MiniMax validator
  // only checks that the key is not empty, so the test needs no network.
  it('marks the provider configured after the user enters a valid API key', async () => {
    storeConfiguredProvider({ ...savedCredentials, apiKey: '' })

    const loaded = pageCatalogLoad(pinia)
    await renderPage(pinia)

    await page.getByPlaceholder('API Key').fill('user-entered-key')

    await expect.poll(() => storedConfig()?.apiKey, { timeout: 4000 }).toBe('user-entered-key')
    await expect.poll(() => storedProvider()?.status, { timeout: 4000 }).toBe('configured')
    // The saved key also loads the catalog. The test must not end before it.
    await loaded
  })

  // ROOT CAUSE:
  //
  // `SpeechPlayground` owned the picked voice in a local ref with no selection
  // binding. A pick changed the preview request only, so nothing was saved and
  // a reopened page fell back to the first entry. The page now binds the
  // playground to the persisted `configs[providerId].voice`.
  it('keeps a picked voice after the page is reopened', async () => {
    storeConfiguredProvider(savedCredentials)

    const loaded = pageCatalogLoad(pinia)
    const screen = await renderPage(pinia)

    await expect.poll(() => useSpeechStore(pinia).availableVoices[providerId]?.length, { timeout: 5000 })
      .toBe(3)
    await loaded

    // A non-default choice, so a fallback to the first entry cannot pass.
    await voiceSelector().click()
    await page.getByText('Wise Scholar').click()

    await expect.poll(() => useProviderConfigStore(pinia).configs[providerId]?.voice, { timeout: 5000 })
      .toBe('Spanish_WiseScholar')
    await expect.poll(() => storedConfig()?.voice, { timeout: 5000 }).toBe('Spanish_WiseScholar')

    // A fresh store proves the choice came back from storage, not from memory.
    screen.unmount()
    const reopened = createPinia()
    stores.push(reopened)
    const reloaded = pageCatalogLoad(reopened)
    const restored = await renderPage(reopened)

    await expect.poll(() => useSpeechStore(reopened).availableVoices[providerId]?.length, { timeout: 5000 })
      .toBe(3)
    await expect.poll(() => voiceLabel(restored.getByRole('combobox', { name: /Select preferred voice/ })), { timeout: 5000 })
      .toContain('Wise Scholar')
    await reloaded
  }, 30_000)

  // A voice the catalog no longer lists cannot be synthesized, so the preview
  // falls back to a listed one. The fallback is not a user choice. The page
  // must keep the saved voice until the user picks another one.
  it('previews a listed voice when the saved one is gone, and saves only a user pick', async () => {
    storeConfiguredProvider({ ...savedCredentials, voice: 'Spanish_Serene_Woman' })

    const loaded = pageCatalogLoad(pinia)
    const screen = await renderPage(pinia)

    await expect.poll(() => useSpeechStore(pinia).availableVoices[providerId]?.length, { timeout: 5000 })
      .toBe(3)

    await expect.poll(() => voiceLabel(screen.getByRole('combobox', { name: /Select preferred voice/ })), { timeout: 5000 })
      .toContain('Graceful Lady')
    await loaded
    expect(useProviderConfigStore(pinia).configs[providerId]?.voice).toBe('Spanish_Serene_Woman')
    expect(storedConfig()?.voice).toBe('Spanish_Serene_Woman')

    await voiceSelector().click()
    await page.getByText('Wise Scholar').click()

    await expect.poll(() => storedConfig()?.voice, { timeout: 5000 }).toBe('Spanish_WiseScholar')
  }, 30_000)

  // ROOT CAUSE:
  //
  // The combobox reports no update when the picked entry equals its value. The
  // preview fallback was that value, so the voice on screen could not be saved.
  it('saves the previewed fallback when the user picks that same voice', async () => {
    storeConfiguredProvider({ ...savedCredentials, voice: 'Spanish_Serene_Woman' })

    const loaded = pageCatalogLoad(pinia)
    await renderPage(pinia)

    await expect.poll(() => voiceLabel(voiceSelector()), { timeout: 5000 }).toContain('Graceful Lady')
    await loaded
    expect(storedConfig()?.voice).toBe('Spanish_Serene_Woman')

    await voiceSelector().click()
    await page.getByRole('option', { name: /Graceful Lady/ }).click()

    await expect.poll(() => storedConfig()?.voice, { timeout: 5000 }).toBe('English_Graceful_Lady')
    await expect.poll(() => voiceLabel(voiceSelector()), { timeout: 5000 }).toContain('Graceful Lady')
  }, 30_000)
})
