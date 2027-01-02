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
import { useSyncPreferencesStore } from '../../../../stores/sync-preferences'

const { cloudDefault } = vi.hoisted(() => ({
  // Onboarding asks Cloud for the template. A test never reaches the real Cloud, so it answers like an offline device.
  cloudDefault: vi.fn(async (_options: unknown): Promise<unknown> => {
    throw new Error('No cloud template')
  }),
}))

// The market template rolls out behind a Cloud flag. These tests run with it on.
// NOTICE:
// A factory that awaits importOriginal for this store never resolves in browser mode, and the whole file hangs.
// Only useFeatureFlagsStore is imported from this module by the stores that onboarding loads.
// Seen in rc with vitest 4.1.12 browser mode on 2026-12-06.
// Remove when the factory can load the original module, or when the test sets the flag through the real store.
vi.mock('../../../../stores/feature-flags', () => ({
  useFeatureFlagsStore: () => ({ isEnabled: (key: string) => key === 'market-character-template' }),
}))

vi.mock('@proj-airi/cloud-client', async importOriginal => ({
  ...await importOriginal<typeof import('@proj-airi/cloud-client')>(),
  marketServiceGetMarketDefault: cloudDefault,
}))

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
    expect(document.body.textContent).not.toContain('Not now')
  })

  /**
   * @example
   * it('keeps custom provider setup in direct builds', async () => {})
   */
  it('keeps custom provider setup in direct builds', async () => {
    await renderWelcomeStep(true)

    expect(document.body.textContent).toContain('Not now')
  })
})

describe('desktop onboarding sign-in', () => {
  it('saves the sync choice before it requests login', async () => {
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

    const syncPreferences = useSyncPreferencesStore(pinia)
    expect(syncPreferences.chosen).toBe(false)

    await screen.getByRole('button', { name: 'Sign in', exact: true }).click()

    await expect.poll(() => useAuthStore(pinia).needsLogin).toBe(true)
    // The main switch starts on, and API keys stay on the device until the user turns them on.
    expect(syncPreferences.chosen).toBe(true)
    expect(syncPreferences.isEnabled('characters')).toBe(true)
    expect(syncPreferences.isEnabled('settings')).toBe(true)
    expect(syncPreferences.isEnabled('secrets')).toBe(false)
  })

  it('keeps everything on the device when the user turns the main switch off', async () => {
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

    await screen.getByRole('switch', { name: 'Turn on cloud sync after sign-in' }).click()
    await screen.getByRole('button', { name: 'Sign in', exact: true }).click()

    const syncPreferences = useSyncPreferencesStore(pinia)
    await expect.poll(() => syncPreferences.chosen).toBe(true)
    expect(syncPreferences.isEnabled('characters')).toBe(false)
    expect(syncPreferences.isEnabled('settings')).toBe(false)
    expect(syncPreferences.isEnabled('secrets')).toBe(false)
  })
})

describe('onboarding public links', () => {
  it('links to public pricing and terms without requiring sign-in', async () => {
    const screen = await renderWelcomeStep(true)

    await expect.element(screen.getByRole('link', { name: 'Pricing' })).toHaveAttribute('href', AIRI_FLUX_URL)
    await expect.element(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', AIRI_TERMS_URL)
  })
})

// The welcome step refreshes the starter card at the first start and when the language changes. These tests check
// that trigger. The `refreshStarterCard` tests in `airi-card.test.ts` check what a refresh writes.
describe('onboarding language choice', () => {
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

  it('gives the unedited starter card the bundled description of the chosen language', async () => {
    const { cardStore, i18n } = await renderWithStarterCard()
    const english = cardStore.builtInCard.description
    expect(cardStore.activeCard?.description).toBe(english)

    i18n.global.locale.value = 'zh-Hans'

    await expect.poll(() => cardStore.activeCard?.description).not.toBe(english)
    expect(cardStore.activeCard?.description).toBe(cardStore.builtInCard.description)
  })

  it('gives the unedited starter card the cloud template of the chosen language', async () => {
    cloudDefault.mockImplementation(async (options: unknown) => {
      const locale = (options as { query: { locale: string } }).query.locale
      return { data: { locale, detail: { item: { id: `iru-${locale}` }, latest: { version: 1, content: { card: { name: 'Iru', version: '2.0.0', description: `Market template (${locale})` } } } } } }
    })
    const { cardStore, i18n } = await renderWithStarterCard()
    await expect.poll(() => cardStore.activeCard?.description).toBe('Market template (en)')

    i18n.global.locale.value = 'zh-Hans'

    // The store test `gives the starter card the item of the language that the user chose` checks the market source.
    await expect.poll(() => cardStore.activeCard?.description).toBe('Market template (zh-Hans)')
    cloudDefault.mockReset()
    cloudDefault.mockRejectedValue(new Error('No cloud template'))
  })

  it('keeps a description that the user edited', async () => {
    const { cardStore, i18n } = await renderWithStarterCard()
    await cardStore.updateCard(cardStore.activeCardId, { ...cardStore.activeCard!, description: 'My own persona' })

    i18n.global.locale.value = 'zh-Hans'
    await nextTick()

    expect(cardStore.activeCard?.description).toBe('My own persona')
  })
})
