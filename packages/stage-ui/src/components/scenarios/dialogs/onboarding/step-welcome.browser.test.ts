import en from '@proj-airi/i18n/locales/en'
import zhHans from '@proj-airi/i18n/locales/zh-Hans'

import { createFallbackOptions } from '@proj-airi/i18n'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'

import StepWelcome from './step-welcome.vue'

import { AIRI_FLUX_URL, AIRI_TERMS_URL } from '../../../../constants/public-links'
import { useAuthStore } from '../../../../stores/auth'
import { useAiriCardStore } from '../../../../stores/modules/airi-card'

afterEach(() => {
  vi.unstubAllEnvs()
  // The card store keeps its cards in the local storage.
  localStorage.clear()
})

/** Creates the production English localization surface used by onboarding stores. */
function createTestI18n() {
  return createI18n({
    legacy: false,
    locale: 'en',
    messages: {
      en,
    },
  })
}

/** Renders the welcome step with real Pinia and i18n plugins. */
async function renderWelcomeStep(customProviderSetupEnabled: boolean) {
  return render(StepWelcome, {
    props: {
      customProviderSetupEnabled,
      onNext: vi.fn(),
    },
    global: {
      directives: {
        motion: {},
      },
      plugins: [createPinia(), createTestI18n()],
    },
  })
}

/**
 * @example
 * describe('Steam onboarding provider restrictions', () => {})
 */
describe('steam onboarding provider restrictions', () => {
  /**
   * @example
   * it('keeps login without custom provider setup in Steam builds', async () => {})
   */
  it('keeps login without custom provider setup in Steam builds', async () => {
    // ROOT CAUSE:
    //
    // The welcome step rendered its local-provider action without consulting
    // the distribution restriction already used by settings and provider stores.
    // A clean Steam install therefore exposed BYOK during onboarding even though
    // the same provider paths were hidden after setup.
    await renderWelcomeStep(false)

    expect(document.body.textContent).toContain('Sign in')
    expect(document.body.textContent).not.toContain('Setup with your provider')
  })

  /**
   * @example
   * it('keeps custom provider setup in direct builds', async () => {})
   */
  it('keeps custom provider setup in direct builds', async () => {
    await renderWelcomeStep(true)

    expect(document.body.textContent).toContain('Setup with your provider')
  })
})

describe('desktop onboarding sign-in', () => {
  it('requests login through the auth store', async () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')
    const pinia = createPinia()
    const screen = await render(StepWelcome, {
      props: {
        customProviderSetupEnabled: true,
        onNext: vi.fn(),
      },
      global: {
        directives: { motion: {} },
        plugins: [pinia, createTestI18n()],
      },
    })

    await screen.getByRole('button', { name: 'Sign in' }).click()

    await expect.poll(() => useAuthStore(pinia).needsLogin).toBe(true)
  })
})

describe('onboarding public links', () => {
  it('links to public pricing and terms without requiring sign-in', async () => {
    const screen = await renderWelcomeStep(true)

    await expect.element(screen.getByRole('link', { name: 'Pricing' })).toHaveAttribute('href', AIRI_FLUX_URL)
    await expect.element(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', AIRI_TERMS_URL)
  })
})

describe('onboarding language choice', () => {
  const nativeFetch = globalThis.fetch

  /** Answers the starter template request. Without a template, the server is unreachable. Other requests reach the browser. */
  function stubStarterTemplate(description?: string) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href)
      if (!url.pathname.endsWith('/api/v1/character-templates/starter'))
        return nativeFetch(input, init)
      if (!description)
        throw new TypeError('Failed to fetch')
      return Response.json({ id: 'starter', revision: 1, card: { name: 'Iru', version: '1.0.0', description: `${description} (${url.searchParams.get('language')})` } })
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** Renders the welcome step in English, in an app that creates the starter card as a first start does. */
  async function renderWithStarterCard() {
    const pinia = createPinia()
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en, 'zh-Hans': zhHans }, ...createFallbackOptions(console.warn) })
    const App = defineComponent({
      setup() {
        // The card store creates its runtime stores in the setup of the app, where they can bind i18n.
        void useAiriCardStore().initialize()
        return () => h(StepWelcome, { customProviderSetupEnabled: true, onNext: vi.fn() })
      },
    })
    await render(App, {
      global: {
        directives: { motion: {} },
        plugins: [pinia, i18n],
      },
    })
    const cardStore = useAiriCardStore(pinia)
    await expect.poll(() => cardStore.activeCard).toBeDefined()
    return { cardStore, i18n }
  }

  it('gives the starter card the bundled description of the chosen language without the server', async () => {
    stubStarterTemplate()
    const { cardStore, i18n } = await renderWithStarterCard()
    const english = cardStore.builtInCard.description
    expect(cardStore.activeCard?.description).toBe(english)

    i18n.global.locale.value = 'zh-Hans'

    await expect.poll(() => cardStore.activeCard?.description).not.toBe(english)
    expect(cardStore.activeCard?.description).toBe(cardStore.builtInCard.description)
  })

  it('gives the starter card the template of the server in the chosen language', async () => {
    stubStarterTemplate('Server template')
    const { cardStore, i18n } = await renderWithStarterCard()
    await expect.poll(() => cardStore.activeCard?.description).toBe('Server template (en)')

    i18n.global.locale.value = 'zh-Hans'

    await expect.poll(() => cardStore.activeCard?.description).toBe('Server template (zh-Hans)')
  })

  it('keeps a description that the user edited', async () => {
    const fetchMock = stubStarterTemplate('Server template')
    const { cardStore, i18n } = await renderWithStarterCard()
    await expect.poll(() => cardStore.activeCard?.description).toBe('Server template (en)')
    await cardStore.updateCard(cardStore.activeCardId, { ...cardStore.activeCard!, description: 'My own persona' })
    const requests = fetchMock.mock.calls.filter(([input]) => String(input).includes('/character-templates/')).length

    i18n.global.locale.value = 'zh-Hans'
    await nextTick()

    expect(cardStore.activeCard?.description).toBe('My own persona')
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('/character-templates/')).length).toBe(requests)
  })
})
