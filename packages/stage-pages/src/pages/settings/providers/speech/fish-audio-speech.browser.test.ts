import en from '@proj-airi/i18n/locales/en'

import { PiniaColada } from '@pinia/colada'
import { seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { page, userEvent } from 'vitest/browser'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'

import FishAudioSpeechPage from './fish-audio-speech.vue'

import 'virtual:uno.css'

const providerId = 'fish-audio-speech'

describe('fish audio speech settings page', () => {
  let pinia: ReturnType<typeof createPinia>
  let sendCatalog: () => void

  beforeEach(() => {
    pinia = createPinia()
    const catalogReady = new Promise<void>(resolve => sendCatalog = resolve)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      await catalogReady
      return Response.json({ voices: [{ id: 'cloned-voice', name: 'My clone', languages: [] }] })
    }))
    seedProfileSetting('providers.configured', {
      [providerId]: {
        id: providerId,
        definitionId: providerId,
        config: { apiKey: 'saved-key', baseUrl: 'https://unspeech.example.com/v1/' },
        status: 'configured',
        configuredBy: 'user',
      },
    })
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
    return await render(FishAudioSpeechPage, {
      global: {
        plugins: [pinia, PiniaColada, router, createI18n({ legacy: false, locale: 'en', messages: { en } })],
        directives: { motion: {} },
      },
    })
  }

  function savedVoice() {
    return useProviderConfigStore(pinia).configs[providerId]?.voice
  }

  // ROOT CAUSE:
  //
  // The playground selects the first account voice when the catalog arrives and no voice is saved.
  // The page copied it into the Voice ID field over an ID that the user still typed.
  //
  // The page now copies a selection only while the field holds no edit.
  it('keeps a typed voice ID when the catalog arrives before the user commits it', async () => {
    const screen = await renderPage()
    const field = screen.getByRole('textbox', { name: /Voice ID/ })
    await field.click()
    await userEvent.keyboard('public-voice-id')

    sendCatalog()

    await expect.poll(savedVoice, { timeout: 5000 }).toBe('cloned-voice')
    await expect.element(field).toHaveValue('public-voice-id')

    await userEvent.keyboard('{Enter}')

    await expect.poll(savedVoice, { timeout: 5000 }).toBe('public-voice-id')
    await expect.element(field).toHaveValue('public-voice-id')
  })

  it('shows the selected catalog voice in a field without an edit', async () => {
    const screen = await renderPage()

    sendCatalog()

    await expect.element(screen.getByRole('textbox', { name: /Voice ID/ }), { timeout: 5000 }).toHaveValue('cloned-voice')
  })
})
