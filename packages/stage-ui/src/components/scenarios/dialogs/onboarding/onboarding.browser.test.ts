import type { LeadershipMode, SyncedPiniaRuntime } from 'pinia-plugin-synced'
import type { App } from 'vue'

import type { DevicePermission, DevicePermissionStatus } from '../../../../stores/device-permissions'
import type { OnboardingStepLaterHandler, OnboardingStepNextHandler } from './types'

import en from '@proj-airi/i18n/locales/en'

import { PiniaColada } from '@pinia/colada'
import { getDeviceSettingValue, getProfileSettingValue, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { createApp, defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import OnboardingDialog from './onboarding.vue'
import StepProviderConfiguration from './step-provider-configuration.vue'

import { isSherpawModelBundled } from '../../../../libs/providers/providers/sherpaw/model-assets'
import { useAuthStore } from '../../../../stores/auth'
import { useDevicePermissionsStore } from '../../../../stores/device-permissions'
import { sharedOnboardingSteps, useOnboardingStore } from '../../../../stores/onboarding'
import { useProviderConfigStore } from '../../../../stores/providers/config'
import { useProviderStore } from '../../../../stores/providers/provider'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

// The Sherpaw Vite plugin of each app decides at build time which model packs are bundled. Desktop bundles the voiceprint model.
vi.mock('../../../../libs/providers/providers/sherpaw/model-assets', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../libs/providers/providers/sherpaw/model-assets')>(),
  isSherpawModelBundled: vi.fn(() => false),
}))

const syncedContexts: Array<{
  app: App
  pinia: ReturnType<typeof createPinia>
  runtime: SyncedPiniaRuntime
}> = []

function createSyncedContext(namespace: string, leadership: LeadershipMode) {
  const pinia = createPinia()
  const runtime = createSyncedPiniaPlugin({
    callTimeout: 1000,
    leadership,
    namespace,
  })
  pinia.use(runtime.plugin)
  let providerStore: ReturnType<typeof useProviderStore> | undefined
  let providerConfigStore: ReturnType<typeof useProviderConfigStore> | undefined
  const app = createApp({
    setup() {
      providerStore = useProviderStore()
      providerConfigStore = useProviderConfigStore()
      return () => null
    },
  })
  app
    .use(createI18n({ legacy: false, locale: 'en', messages: { en } }))
    .use(pinia)
    .mount(document.createElement('div'))
  if (!providerStore || !providerConfigStore)
    throw new Error('Provider stores did not initialize')

  syncedContexts.push({ app, pinia, runtime })
  return { pinia, providerConfigStore, providerStore, runtime }
}

function createTestI18n() {
  return createI18n({ legacy: false, locale: 'en', messages: { en } })
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(isSherpawModelBundled).mockReturnValue(false)
  // The validators, model listing, and the ping check all run against the
  // configured gateway. One stub answers every OpenAI-compatible endpoint.
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/chat/completions')) {
      // `@xsai/text-chat` always requests a stream, so the stub answers with SSE.
      const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 0, model: 'grok-4.6', choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return Response.json({ object: 'list', data: [{ id: 'grok-4.6' }, { id: 'grok-4.5' }] })
  }))
})

afterEach(() => {
  for (const context of syncedContexts.splice(0)) {
    context.app.unmount()
    context.runtime.dispose()
    disposePinia(context.pinia)
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  localStorage.clear()
})

it('publishes the onboarding login click on the leader', async () => {
  vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')
  const namespace = `onboarding-login:${crypto.randomUUID()}`
  const leader = createSyncedContext(namespace, 'leader-only')
  await expect.poll(() => leader.runtime.isLeader()).toBe(true)
  const follower = createSyncedContext(namespace, 'follower-only')
  await expect.poll(() => follower.runtime.getLeaderId()).toBe(leader.runtime.participantId)
  const screen = await render(OnboardingDialog, {
    global: { plugins: [follower.pinia, PiniaColada, createTestI18n()] },
  })

  await screen.getByRole('button', { name: 'Sign in' }).click()

  await expect.poll(() => useAuthStore(leader.pinia).needsLogin).toBe(true)
  await expect.poll(() => useAuthStore(follower.pinia).needsLogin).toBe(true)
})

// ROOT CAUSE:
//
// saveProviderConfiguration wrote credentials through the `configs` computed
// projection, so the save never reached the owning synchronized state and was
// discarded on recompute — fetchModelsForProvider then returned an empty
// catalog ("no models available") despite validation succeeding.
//
// The desktop onboarding window is a sync follower; this test drives the real
// dialog there and asserts the save reaches the leader and localStorage.
it('persists configured credentials through the leader and loads the model list', async () => {
  const namespace = `onboarding-dialog:${crypto.randomUUID()}`
  const leader = createSyncedContext(namespace, 'leader-only')
  await expect.poll(() => leader.runtime.isLeader()).toBe(true)

  const follower = createSyncedContext(namespace, 'follower-only')
  await expect.poll(() => follower.runtime.getLeaderId()).toBe(leader.runtime.participantId)

  const screen = await render(OnboardingDialog, {
    global: { plugins: [follower.pinia, PiniaColada, createTestI18n()] },
  })

  await screen.getByRole('button', { name: 'Setup with your provider' }).click()

  // The provider card is a label with a visually hidden radio input; click the
  // card title text instead of the input, which decorative elements overlap.
  const providerCard = screen.getByText('OpenAI Compatible').first()
  await expect.element(providerCard).toBeInTheDocument()
  await providerCard.click()
  await screen.getByRole('button', { name: 'Next' }).click()

  // The API key field is a password input whose placeholder is 'API Key' for
  // openai-compatible; the base URL field keeps the schema default placeholder.
  const apiKeyInput = page.getByPlaceholder('API Key')
  await expect.element(apiKeyInput).toBeInTheDocument()
  await apiKeyInput.fill('sk-test-onboarding')
  await screen.getByRole('button', { name: 'Next' }).click()

  const providerId = 'openai-compatible'
  const expectedConfig = { apiKey: 'sk-test-onboarding', baseUrl: 'https://api.openai.com/v1' }

  // The leader owns persistence and must hold the saved credentials.
  await expect.poll(() => leader.providerConfigStore.getProviderConfig(providerId)).toMatchObject(expectedConfig)
  // The dialog saves the config and then the status, each through its own
  // leader call, so the status can reach the leader after the config.
  await expect.poll(() => leader.providerConfigStore.providers[providerId]?.status).toBe('configured')
  await expect.poll(() => leader.providerConfigStore.addedProviders[providerId]).toBe(true)

  await expect.poll(() => getProfileSettingValue<Record<string, unknown>>('providers.configured') ?? {}).toMatchObject({
    [providerId]: { config: expectedConfig },
  })

  // The model list loads through the leader and becomes visible in the
  // follower's replicated runtime state and in the step UI.
  await expect.poll(
    () => follower.providerStore.getModelsForProvider(providerId).map(model => model.id),
    { timeout: 10_000 },
  ).toContain('grok-4.6')
  await expect.element(screen.getByText('grok-4.6')).toBeInTheDocument()
})

// ROOT CAUSE:
//
// The configuration step kept its form in component-local refs and reset them
// in initializeForm() on every mount. Each step change remounts the step, so
// going back from model selection wiped the typed API key and restored the
// default base URL.
it('rehydrates the configuration form from the saved provider configuration', async () => {
  const context = createSyncedContext(`onboarding-step:${crypto.randomUUID()}`, 'leader-only')
  await context.providerConfigStore.ensureProvider('openai-compatible', 'openai-compatible', {})
  await context.providerConfigStore.patchProviderConfig('openai-compatible', {
    apiKey: 'sk-saved-key',
    baseUrl: 'https://saved.example.com/v1',
  })

  await vi.waitFor(() => {
    expect(context.providerStore.allChatProvidersMetadata.some(provider => provider.id === 'openai-compatible')).toBe(true)
  })
  const metadata = context.providerStore.allChatProvidersMetadata.find(provider => provider.id === 'openai-compatible')
  if (!metadata)
    throw new Error('openai-compatible metadata did not initialize')

  await render(StepProviderConfiguration, {
    props: {
      selectedProviderId: 'openai-compatible',
      selectedProvider: metadata,
      onNext: () => {},
      onPrevious: () => {},
    },
    global: { plugins: [context.pinia, PiniaColada, createTestI18n()] },
  })

  await expect.element(page.getByPlaceholder('API Key')).toHaveValue('sk-saved-key')
  await expect.element(page.getByPlaceholder('https://api.openai.com/v1')).toHaveValue('https://saved.example.com/v1')
})

/** A host step with one button for each handler that the flow gives it. */
const HostStep = defineComponent(
  (props: { onNext: OnboardingStepNextHandler, onLater?: OnboardingStepLaterHandler }) => () => h('div', [
    h('button', { onClick: () => props.onNext() }, 'Continue'),
    props.onLater ? h('button', { onClick: () => props.onLater?.() }, 'Later') : null,
  ]),
  { props: ['onNext', 'onLater'] },
)

/** Records every shared step as done, as a device that finished the first onboarding. */
function seedFinishedSharedSteps() {
  seedProfileSetting('onboarding.steps', Object.fromEntries(
    sharedOnboardingSteps.map(step => [step.id, { version: step.version, outcome: 'done', at: 0 }]),
  ))
}

function readStepRecords() {
  return getProfileSettingValue<Record<string, { version: number, outcome: string, at: number }>>('onboarding.steps') ?? {}
}

it('shows only the host step whose version increased, and records it through the leader at the finish', async () => {
  seedFinishedSharedSteps()
  seedProfileSetting('onboarding.steps', { ...readStepRecords(), 'host-notice': { version: 1, outcome: 'done', at: 0 } })
  // The desktop onboarding window is a follower. The leader must persist the records.
  const namespace = `onboarding-versions:${crypto.randomUUID()}`
  const leader = createSyncedContext(namespace, 'leader-only')
  await expect.poll(() => leader.runtime.isLeader()).toBe(true)
  // The main window creates the onboarding store at startup, so the leader can answer the follower.
  useOnboardingStore(leader.pinia)
  const follower = createSyncedContext(namespace, 'follower-only')
  await expect.poll(() => follower.runtime.getLeaderId()).toBe(leader.runtime.participantId)
  const configured = vi.fn()

  const screen = await render(OnboardingDialog, {
    props: { extraSteps: [{ id: 'host-notice', version: 2, component: HostStep }], onConfigured: configured },
    global: { plugins: [follower.pinia, PiniaColada, createTestI18n()] },
  })

  await expect.element(screen.getByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
  await expect.element(screen.getByRole('button', { name: 'Later' })).not.toBeInTheDocument()
  await screen.getByRole('button', { name: 'Continue' }).click()

  await vi.waitFor(() => expect(configured).toHaveBeenCalled())
  expect(readStepRecords()['host-notice']).toMatchObject({ version: 2, outcome: 'done' })
})

it('keeps the later record of an optional step that the user postponed', async () => {
  seedFinishedSharedSteps()
  const context = createSyncedContext(`onboarding-later:${crypto.randomUUID()}`, 'leader-only')
  await expect.poll(() => context.runtime.isLeader()).toBe(true)
  const configured = vi.fn()

  const screen = await render(OnboardingDialog, {
    props: { extraSteps: [{ id: 'host-permissions', version: 2, optional: true, component: HostStep }], onConfigured: configured },
    global: { plugins: [context.pinia, PiniaColada, createTestI18n()] },
  })

  await screen.getByRole('button', { name: 'Later' }).click()

  await vi.waitFor(() => expect(configured).toHaveBeenCalled())
  expect(readStepRecords()['host-permissions']).toMatchObject({ version: 2, outcome: 'later' })
})

// Found in the review of https://github.com/moeru-ai/airi/pull/3296
// ROOT CAUSE:
//
// The Sign in button hid the dialog before sign-in finished. Pocket opens sign-in outside
// the app, so a canceled sign-in returned to no dialog, and local setup waited for the next start.
//
// We fixed this by keeping the dialog open until `closeAfterAuthentication`.
it('keeps the dialog open after the Sign in click', async () => {
  // Electron consumes the login request through IPC, so the test does not open a browser sign-in.
  vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')
  const context = createSyncedContext(`onboarding-sign-in:${crypto.randomUUID()}`, 'leader-only')
  await expect.poll(() => context.runtime.isLeader()).toBe(true)
  const store = useOnboardingStore(context.pinia)
  store.forceShowSetup()

  const screen = await render(OnboardingDialog, {
    global: { plugins: [context.pinia, PiniaColada, createTestI18n()] },
  })
  await screen.getByRole('button', { name: 'Sign in' }).click()

  await expect.poll(() => useAuthStore(context.pinia).needsLogin).toBe(true)
  expect(store.showingSetup).toBe(true)
})

// ROOT CAUSE:
//
// Sign-in closed the whole flow, so a signed-in user never saw the permissions step.
// Sign-in finishes only provider setup. The open flow goes on with the permissions.
it('goes on to the permissions step after sign-in', async () => {
  const context = createSyncedContext(`onboarding-sign-in-permissions:${crypto.randomUUID()}`, 'leader-only')
  await expect.poll(() => context.runtime.isLeader()).toBe(true)
  useDevicePermissionsStore(context.pinia).register([{
    id: 'notifications',
    kind: 'notifications',
    titleKey: 'settings.dialogs.onboarding.permissions.notificationsTitle',
    descriptionKey: 'settings.dialogs.onboarding.permissions.notificationsDescription',
    check: async () => 'not-determined',
    request: async () => {},
  }])
  const store = useOnboardingStore(context.pinia)
  store.forceShowSetup()
  const screen = await render(OnboardingDialog, {
    global: { plugins: [context.pinia, PiniaColada, createTestI18n()] },
  })
  await expect.element(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()

  await store.closeAfterAuthentication()

  await expect.element(screen.getByRole('heading', { name: 'Get reminders from your character' })).toBeInTheDocument()
  expect(store.showingSetup).toBe(true)
})

/**
 * Renders the flow for a user who finished provider setup, on a host with one permission. Without `permission`, it is
 * a notifications permission. Its `request` grants it, as a user who allows the system prompt.
 */
async function renderPermissionsFlow(permission?: DevicePermission) {
  seedProfileSetting('onboarding.steps', Object.fromEntries(
    sharedOnboardingSteps.filter(step => step.scope === 'provider-setup').map(step => [step.id, { version: step.version, outcome: 'done', at: 0 }]),
  ))
  const context = createSyncedContext(`onboarding-permissions:${crypto.randomUUID()}`, 'leader-only')
  await expect.poll(() => context.runtime.isLeader()).toBe(true)
  let status: DevicePermissionStatus = 'not-determined'
  useDevicePermissionsStore(context.pinia).register([permission ?? {
    id: 'notifications',
    kind: 'notifications',
    titleKey: 'settings.dialogs.onboarding.permissions.notificationsTitle',
    descriptionKey: 'settings.dialogs.onboarding.permissions.notificationsDescription',
    check: async () => status,
    request: async () => {
      status = 'granted'
    },
  }])
  const configured = vi.fn()
  const screen = await render(OnboardingDialog, {
    props: { onConfigured: configured },
    global: { plugins: [context.pinia, PiniaColada, createTestI18n()] },
  })
  return { screen, configured }
}

it('shows only the permissions step to a user who finished provider setup, and records Set up later', async () => {
  const { screen, configured } = await renderPermissionsFlow()

  await expect.element(screen.getByRole('heading', { name: 'Get reminders from your character' })).toBeInTheDocument()
  await screen.getByRole('button', { name: 'Set up later' }).click()

  await vi.waitFor(() => expect(configured).toHaveBeenCalled())
  expect(readStepRecords().permissions).toMatchObject({ version: 1, outcome: 'later' })
})

it('shows a skipped permission in the summary, and records the step as done', async () => {
  const { screen, configured } = await renderPermissionsFlow()

  await screen.getByRole('button', { name: 'Skip' }).click()
  await expect.element(screen.getByRole('heading', { name: 'Almost there' })).toBeInTheDocument()
  await expect.element(screen.getByText('Skipped. You do not get reminders.')).toBeInTheDocument()
  await expect.element(screen.getByRole('button', { name: 'Notifications, Skipped' })).toBeInTheDocument()
  await screen.getByRole('button', { name: 'Done' }).click()

  await vi.waitFor(() => expect(configured).toHaveBeenCalled())
  expect(readStepRecords().permissions).toMatchObject({ version: 1, outcome: 'done' })
})

it('continues after the user allows a permission, and shows it as granted in the summary', async () => {
  const { screen } = await renderPermissionsFlow()

  await screen.getByRole('button', { name: 'Allow' }).click()
  await screen.getByRole('button', { name: 'Continue' }).click()

  await expect.element(screen.getByRole('heading', { name: 'You\'re all set' })).toBeInTheDocument()
  await expect.element(screen.getByRole('img', { name: 'Granted' })).toBeInTheDocument()
  // The steps are buttons, so the user can go back to a permission from the summary.
  await screen.getByRole('button', { name: 'Notifications, Allowed' }).click()
  await expect.element(screen.getByRole('heading', { name: 'Get reminders from your character' })).toBeInTheDocument()
})

it('goes back to the previous permission page from the summary', async () => {
  const { screen } = await renderPermissionsFlow()

  await screen.getByRole('button', { name: 'Skip' }).click()
  await expect.element(screen.getByRole('heading', { name: 'Almost there' })).toBeInTheDocument()
  await screen.getByRole('button', { name: 'Back' }).click()

  await expect.element(screen.getByRole('heading', { name: 'Get reminders from your character' })).toBeInTheDocument()
})

it('opens a skipped permission again from the summary', async () => {
  const { screen } = await renderPermissionsFlow()

  await screen.getByRole('button', { name: 'Skip' }).click()
  await screen.getByRole('button', { name: 'Set up Notifications' }).click()

  await expect.element(screen.getByRole('heading', { name: 'Get reminders from your character' })).toBeInTheDocument()
})

// https://github.com/moeru-ai/airi/pull/3383#discussion_r4466446388
// ROOT CAUSE:
//
// A denied web microphone offered "Open System Settings". A page cannot open the site settings,
// and the browser does not ask again, so the button did nothing.
//
// We fixed this with `deniedHintKey`. The page shows where to allow it, and the button says "Try again".
it('tells the user where to allow a denied permission when the host cannot open its settings', async () => {
  const { screen } = await renderPermissionsFlow({
    id: 'microphone',
    kind: 'microphone',
    titleKey: 'settings.dialogs.onboarding.permissions.microphoneTitle',
    descriptionKey: 'settings.dialogs.onboarding.permissions.microphoneDescription',
    deniedHintKey: 'settings.pages.modules.hearing.sections.section.input-device.blocked-description',
    check: async () => 'denied',
    request: async () => {},
  })

  await expect.element(screen.getByText('Allow the microphone for this site in the browser site settings, then try again.')).toBeVisible()
  await expect.element(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
})

/**
 * Renders the permissions step on a desktop that bundles the voiceprint model, for a user who finished provider setup.
 * The voiceprint page then follows the microphone page, or comes after all pages when the host has no microphone page.
 */
async function renderDeviceSetupFlow(permissions: DevicePermission[]) {
  vi.mocked(isSherpawModelBundled).mockReturnValue(true)
  seedProfileSetting('onboarding.steps', Object.fromEntries(
    sharedOnboardingSteps.filter(step => step.scope === 'provider-setup').map(step => [step.id, { version: step.version, outcome: 'done', at: 0 }]),
  ))
  const context = createSyncedContext(`onboarding-device-setup:${crypto.randomUUID()}`, 'leader-only')
  await expect.poll(() => context.runtime.isLeader()).toBe(true)
  useDevicePermissionsStore(context.pinia).register(permissions)
  const configured = vi.fn()
  const screen = await render(OnboardingDialog, {
    props: { onConfigured: configured },
    global: { plugins: [context.pinia, PiniaColada, createTestI18n()] },
  })
  return { screen, configured }
}

/** A microphone permission. `request` grants it, as a user who allows the system prompt. */
function microphonePermission(): DevicePermission {
  let status: DevicePermissionStatus = 'not-determined'
  return {
    id: 'microphone',
    kind: 'microphone',
    titleKey: 'settings.dialogs.onboarding.permissions.microphoneTitle',
    descriptionKey: 'settings.dialogs.onboarding.permissions.microphoneDescription',
    check: async () => status,
    request: async () => {
      status = 'granted'
    },
  }
}

it('passes the voiceprint page when the user skips the microphone, and shows what it needs', async () => {
  const { screen } = await renderDeviceSetupFlow([microphonePermission()])

  await expect.element(screen.getByRole('heading', { name: 'Let your character hear you' })).toBeInTheDocument()
  await screen.getByRole('button', { name: 'Skip' }).click()

  await expect.element(screen.getByRole('heading', { name: 'Almost there' })).toBeInTheDocument()
  await expect.element(screen.getByText('Needs Microphone first. AIRI cannot recognize your voice.')).toBeInTheDocument()
  await expect.element(screen.getByRole('button', { name: 'Voiceprint, Needs Microphone' })).toBeInTheDocument()

  await screen.getByRole('button', { name: 'Set up Voiceprint' }).click()
  await expect.element(screen.getByRole('heading', { name: 'Voiceprint needs Microphone' })).toBeInTheDocument()

  await screen.getByRole('button', { name: 'Set up Microphone' }).click()
  await expect.element(screen.getByRole('heading', { name: 'Let your character hear you' })).toBeInTheDocument()
})

it('offers the voiceprint page again after the user allows the microphone', async () => {
  const { screen } = await renderDeviceSetupFlow([microphonePermission()])
  await screen.getByRole('button', { name: 'Skip' }).click()
  await expect.element(screen.getByRole('button', { name: 'Voiceprint, Needs Microphone' })).toBeInTheDocument()

  await screen.getByRole('button', { name: 'Microphone, Skipped' }).click()
  await screen.getByRole('button', { name: 'Allow microphone' }).click()

  await screen.getByRole('button', { name: 'Voiceprint, Not set up' }).click()
  await expect.element(screen.getByRole('heading', { name: 'Let your character know your voice' })).toBeInTheDocument()
  await expect.element(screen.getByRole('button', { name: 'Start recording' })).toBeInTheDocument()
})

it('shows the voiceprint page on a host without a microphone page, and Skip changes no setting', async () => {
  const { screen, configured } = await renderDeviceSetupFlow([])

  await expect.element(screen.getByRole('heading', { name: 'Let your character know your voice' })).toBeInTheDocument()
  // Continue waits for the enrollment. Skip moves on without it.
  await expect.element(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  await screen.getByRole('button', { name: 'Skip' }).click()

  await expect.element(screen.getByText('Skipped. AIRI cannot recognize your voice.')).toBeInTheDocument()
  await screen.getByRole('button', { name: 'Done' }).click()

  await vi.waitFor(() => expect(configured).toHaveBeenCalled())
  expect(readStepRecords().permissions).toMatchObject({ version: 1, outcome: 'done' })
  expect(getDeviceSettingValue('voiceprint.records') ?? []).toEqual([])
  expect(getProfileSettingValue('hearing.speaker-recognition-enabled')).not.toBe(true)
})
