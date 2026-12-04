import { afterEach, describe, expect, it, vi } from 'vitest'

import { createOpenpanelAdapter } from './openpanel'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem('airi:openpanel-device')
})

interface SentEvent {
  name: string
  profileId?: string
  deviceId?: string
}

/** Records the events that the SDK posts. The network never receives them. */
function recordSentEvents(): SentEvent[] {
  const events: SentEvent[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const { payload } = JSON.parse(String(init?.body))
    events.push({ name: payload.name, profileId: payload.profileId, deviceId: payload.properties?.__deviceId })
    return new Response(JSON.stringify({ deviceId: 'server-device', sessionId: 'session-1' }), { status: 200 })
  })
  return events
}

function deviceOf(adapter: ReturnType<typeof createOpenpanelAdapter>): string | undefined {
  return adapter.getIdentityHeaders()?.['x-openpanel-device-id']
}

describe('openPanel browser adapter', () => {
  it('drops disabled events and isolates account identity across logout', async () => {
    const requests: RequestInit[] = []
    const destinations: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      destinations.push(String(input))
      if (init)
        requests.push(init)
      return new Response(JSON.stringify({ deviceId: 'server-device', sessionId: 'session-1' }), { status: 200 })
    })
    const adapter = createOpenpanelAdapter({ enabled: false, userId: null })
    expect(adapter.capture('disabled_event', {})).toBe(false)
    expect(adapter.getIdentityHeaders()).toBeNull()
    expect(adapter.setCaptureEnabled(true)).toBe(true)
    const firstDevice = adapter.getIdentityHeaders()?.['x-openpanel-device-id']
    expect(firstDevice).toBeTruthy()
    adapter.identify('alice')
    adapter.capture('checkout_started', {}, { beforeNavigation: true })
    await vi.waitFor(() => expect(requests.some(request => String(request.body).includes('checkout_started'))).toBe(true))
    const checkout = requests.find(request => String(request.body).includes('checkout_started'))!
    expect(checkout.keepalive).toBe(true)
    expect(JSON.parse(String(checkout.body)).payload.profileId).toBe('alice')
    expect(JSON.parse(String(checkout.body)).payload.properties.__deviceId).toBe(firstDevice)

    const originalUrl = window.location.href
    history.replaceState(null, '', `${window.location.pathname}?code=private#fragment`)
    await vi.waitFor(() => expect(requests.some(request => String(request.body).includes('screen_view'))).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 80))
    adapter.capture('navigation_metadata', {})
    await vi.waitFor(() => expect(requests.some(request => String(request.body).includes('navigation_metadata'))).toBe(true))
    const navigation = requests.find(request => String(request.body).includes('navigation_metadata'))!
    expect(String(navigation.body)).not.toContain('code=private')
    expect(String(navigation.body)).not.toContain('#fragment')
    expect(JSON.parse(String(navigation.body)).payload.properties.__path).toBe(originalUrl.split(/[?#]/, 1)[0])
    expect(requests.some(request => String(request.body).includes('code=private'))).toBe(false)

    adapter.resetIdentity()
    expect(adapter.getIdentityHeaders()?.['x-openpanel-device-id']).not.toBe(firstDevice)
    adapter.identify('bob')
    adapter.capture('new_account', {})
    await vi.waitFor(() => expect(requests.some(request => String(request.body).includes('new_account'))).toBe(true))
    const bob = requests.find(request => String(request.body).includes('new_account'))!
    expect(JSON.parse(String(bob.body)).payload.profileId).toBe('bob')
    expect(JSON.parse(String(bob.body)).payload.properties.__deviceId).not.toBe(firstDevice)

    adapter.setCaptureEnabled(false)
    history.replaceState(null, '', originalUrl)
    adapter.capture('disabled_event', {})
    adapter.setCaptureEnabled(true)
    adapter.capture('enabled_event', {})
    await vi.waitFor(() => expect(requests.some(request => String(request.body).includes('enabled_event'))).toBe(true))
    expect(requests.some(request => String(request.body).includes('disabled_event'))).toBe(false)
    expect(destinations.every(url => url.startsWith('https://analytics.airi.build/api/'))).toBe(true)
    expect(requests.every(request => !new Headers(request.headers).has('openpanel-client-secret'))).toBe(true)
    adapter.setCaptureEnabled(false)
  })

  it('sends the first screen view and the first event under the restored account', async () => {
    const events = recordSentEvents()
    const adapter = createOpenpanelAdapter({ enabled: true, userId: 'alice' })

    adapter.capture('app_loaded', {})

    await vi.waitFor(() => expect(events.map(event => event.name)).toEqual(expect.arrayContaining(['app_loaded', 'screen_view'])))
    expect(events.every(event => event.profileId === 'alice')).toBe(true)
    expect(new Set(events.map(event => event.deviceId)).size).toBe(1)
    adapter.setCaptureEnabled(false)
  })

  it('shares one device between two windows and keeps it after a sign-in', async () => {
    const events = recordSentEvents()
    const mainWindow = createOpenpanelAdapter({ enabled: true, userId: null })
    const settingsWindow = createOpenpanelAdapter({ enabled: true, userId: null })
    const anonymousDevice = deviceOf(mainWindow)

    expect(deviceOf(settingsWindow)).toBe(anonymousDevice)

    mainWindow.identify('alice')
    settingsWindow.identify('alice')
    settingsWindow.capture('settings_opened', {})

    await vi.waitFor(() => expect(events.some(event => event.name === 'settings_opened')).toBe(true))
    const settingsOpened = events.find(event => event.name === 'settings_opened')!
    expect(settingsOpened.profileId).toBe('alice')
    expect(settingsOpened.deviceId).toBe(anonymousDevice)
    mainWindow.setCaptureEnabled(false)
    settingsWindow.setCaptureEnabled(false)
  })

  it('replaces the device one time when two windows handle the same logout', () => {
    recordSentEvents()
    const mainWindow = createOpenpanelAdapter({ enabled: true, userId: 'alice' })
    const settingsWindow = createOpenpanelAdapter({ enabled: true, userId: 'alice' })
    const aliceDevice = deviceOf(mainWindow)

    mainWindow.resetIdentity()
    const anonymousDevice = deviceOf(mainWindow)
    settingsWindow.resetIdentity()

    expect(anonymousDevice).not.toBe(aliceDevice)
    expect(deviceOf(settingsWindow)).toBe(anonymousDevice)
    mainWindow.setCaptureEnabled(false)
    settingsWindow.setCaptureEnabled(false)
  })

  it('starts a new device when another account signs in without a logout', async () => {
    const events = recordSentEvents()
    const adapter = createOpenpanelAdapter({ enabled: true, userId: 'alice' })
    const aliceDevice = deviceOf(adapter)

    adapter.identify('bob')
    adapter.capture('bob_event', {})

    await vi.waitFor(() => expect(events.some(event => event.name === 'bob_event')).toBe(true))
    const bobEvent = events.find(event => event.name === 'bob_event')!
    expect(bobEvent.profileId).toBe('bob')
    expect(bobEvent.deviceId).not.toBe(aliceDevice)
    adapter.setCaptureEnabled(false)
  })

  it('keeps the device across a restart of the app', () => {
    recordSentEvents()
    const firstRun = createOpenpanelAdapter({ enabled: true, userId: null })
    const device = deviceOf(firstRun)

    const secondRun = createOpenpanelAdapter({ enabled: true, userId: null })

    expect(deviceOf(secondRun)).toBe(device)
    firstRun.setCaptureEnabled(false)
  })

  it('starts a new device when an anonymous start finds a device of an account', () => {
    recordSentEvents()
    const signedIn = createOpenpanelAdapter({ enabled: true, userId: 'alice' })
    const aliceDevice = deviceOf(signedIn)

    // The session expired while the app was closed, so the next start is anonymous.
    const anonymous = createOpenpanelAdapter({ enabled: true, userId: null })

    expect(deviceOf(anonymous)).not.toBe(aliceDevice)
    signedIn.setCaptureEnabled(false)
  })
})
