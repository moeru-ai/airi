import en from '@proj-airi/i18n/locales/en'

import { seedDeviceSetting } from '@proj-airi/stage-shared/storage'
import { getSpeechBusContext, voiceSnapshotChanged } from '@proj-airi/stage-ui/services/speech/bus'
import { useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { computed, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import ControlsIsland from './index.vue'

import { controlsIslandPlacementKey } from './use-controls-island-placement'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

vi.mock('@proj-airi/electron-vueuse', async () => {
  const { electronControlsMenuOpen } = await import('../../../../shared/eventa')
  return {
    useElectronEventaContext: () => ref({ on: vi.fn(() => vi.fn()), emit: vi.fn() }),
    // The menu window answers the open request with the item that the user chose: here, Microphone settings.
    useElectronEventaInvoke: (event: unknown) => event === electronControlsMenuOpen
      ? vi.fn().mockResolvedValue('open-hearing')
      : vi.fn().mockResolvedValue(false),
    useElectronMouseInElement: () => ({ isOutside: ref(false) }),
  }
})

vi.mock('@moeru/eventa', async importOriginal => ({
  ...await importOriginal<typeof import('@moeru/eventa')>(),
  defineInvoke: () => vi.fn(),
}))

// The card store reads the account refs to synchronize cards. Without an account the user is `local`.
vi.mock('@proj-airi/stage-ui/stores/auth', async () => {
  const { ref } = await import('vue')
  const auth = {
    credits: ref(0),
    isAuthenticated: ref(false),
    needsLogin: ref(false),
    user: ref(null),
    userId: ref('local'),
    onAuthenticated: () => () => {},
    onLogout: () => () => {},
  }
  return { useAuthStore: () => auth }
})

/** `transitions` renders Vue transitions instead of stubs, so a test sees the elements that a user sees. */
function mountControlsIsland(options: { transitions?: boolean } = {}) {
  const pinia = createPinia()
  const dock = ref('bottom-right' as const)
  const screen = render(ControlsIsland, {
    global: {
      provide: {
        [controlsIslandPlacementKey as symbol]: {
          dock,
          isTop: computed(() => false),
          isLeft: computed(() => false),
          motionPhase: ref('idle'),
        },
      },
      plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })],
      directives: { 'track-button': {} },
      stubs: { transition: !options.transitions },
    },
  })
  const device = useSettingsAudioDevice(pinia)
  // The Island only asks the device store. The store owns the browser permission request, which a test cannot answer.
  const askPermission = vi.spyOn(device, 'askPermission')

  return { screen, device, askPermission }
}

beforeEach(async () => {
  await page.viewport(1100, 850)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.style.lineHeight = ''
})

describe('controls Island microphone', () => {
  // The Island button must close the microphone for every feature, not only stop listening.
  it('starts listening after permission, then turns the microphone off without opening Hearing controls', async () => {
    const { screen, device, askPermission } = mountControlsIsland()
    askPermission.mockResolvedValue(true)
    const microphone = screen.getByTestId('controls-island-microphone')

    await expect.element(microphone).toHaveAccessibleName('Turn on microphone')
    await microphone.click()

    await expect.element(microphone).toHaveAttribute('aria-pressed', 'true')
    await expect.element(microphone).toHaveAccessibleName('Turn off microphone')
    expect(device.enabled).toBe(true)
    expect(device.off).toBe(false)
    expect(askPermission).toHaveBeenCalledOnce()
    expect(screen.getByTestId('hearing-config-dialog').query()).toBeNull()

    await microphone.click()

    await expect.element(microphone).toHaveAttribute('aria-pressed', 'false')
    expect(device.off).toBe(true)
    expect(device.enabled).toBe(true)
    expect(askPermission).toHaveBeenCalledOnce()
  })

  it('turns the microphone on again and listens without a second permission request', async () => {
    seedDeviceSetting('audio.input-enabled', true)
    seedDeviceSetting('audio.input-off', true)
    const { screen, device, askPermission } = mountControlsIsland()
    const microphone = screen.getByTestId('controls-island-microphone')
    await expect.element(microphone).toHaveAttribute('aria-pressed', 'false')

    await microphone.click()

    await expect.element(microphone).toHaveAttribute('aria-pressed', 'true')
    expect(device.off).toBe(false)
    expect(device.listening).toBe(true)
    expect(askPermission).not.toHaveBeenCalled()
  })

  it('ignores presses while the permission prompt is pending', async () => {
    const { screen, device, askPermission } = mountControlsIsland()
    const permission = Promise.withResolvers<boolean>()
    askPermission.mockReturnValue(permission.promise)
    const microphone = screen.getByTestId('controls-island-microphone')

    await microphone.click()
    await expect.element(microphone).toBeDisabled()
    ;(microphone.element() as HTMLButtonElement).click()

    expect(askPermission).toHaveBeenCalledOnce()
    expect(device.enabled).toBe(false)

    permission.resolve(true)

    await expect.element(microphone).toBeEnabled()
    await expect.element(microphone).toHaveAttribute('aria-pressed', 'true')
    expect(askPermission).toHaveBeenCalledOnce()
  })

  it('opens Hearing controls when the permission request fails', async () => {
    const { screen, device, askPermission } = mountControlsIsland()
    askPermission.mockResolvedValue(false)

    await screen.getByTestId('controls-island-microphone').click()

    await expect.element(screen.getByTestId('hearing-config-dialog')).toBeVisible()
    await expect.element(screen.getByTestId('hearing-microphone-switch')).toBeVisible()
    expect(device.enabled).toBe(false)
  })

  it('opens Hearing controls from the menu without asking for permission', async () => {
    const { screen, askPermission } = mountControlsIsland()

    await screen.getByTestId('controls-island-more').click()

    await expect.element(screen.getByTestId('hearing-config-dialog')).toBeVisible()
    expect(askPermission).not.toHaveBeenCalled()
  })

  it('keeps the microphone button in place when the microphone turns on', async () => {
    // The tooltip trigger lays out the button on a line, so the button's baseline decides its position.
    // A taller line makes a moved baseline visible as a moved button.
    document.documentElement.style.lineHeight = '2'
    const { screen, askPermission } = mountControlsIsland({ transitions: true })
    askPermission.mockResolvedValue(true)
    const microphone = screen.getByTestId('controls-island-microphone')
    await expect.element(microphone).toBeVisible()
    const before = microphone.element().getBoundingClientRect().top

    await microphone.click()

    await vi.waitFor(() => expect(microphone.element().querySelector('svg')).not.toBeNull())
    expect(microphone.element().getBoundingClientRect().top).toBe(before)
  })

  // The stage window has no hearing capsule, so the microphone button is where the user sees why hearing does not work.
  it('describes a hearing problem on the microphone button', async () => {
    const { screen } = mountControlsIsland()
    const microphone = screen.getByTestId('controls-island-microphone')
    await expect.element(microphone).not.toHaveAccessibleDescription(/./)

    const context = getSpeechBusContext()
    context.emit(voiceSnapshotChanged, { connected: true, drafts: [], microphone: { enabled: true, ready: true } })
    await expect.element(microphone).toHaveAccessibleDescription('Select and configure a Hearing provider in Settings.')

    context.emit(voiceSnapshotChanged, { connected: true, drafts: [], microphone: { enabled: true, ready: false, error: 'Microphone is unavailable' } })
    await expect.element(microphone).toHaveAccessibleDescription('Microphone is unavailable')

    context.emit(voiceSnapshotChanged, { connected: true, drafts: [], microphone: { enabled: false, ready: false } })
    await expect.element(microphone).not.toHaveAccessibleDescription(/./)
  })
})
