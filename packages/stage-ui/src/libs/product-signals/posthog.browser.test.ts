import type { CaptureResult } from 'posthog-js'

import posthog from 'posthog-js'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createPosthogAdapter } from './posthog'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('posthog browser adapter', () => {
  it('drops disabled events, strips URL queries, and isolates accounts across logout', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    vi.spyOn(navigator, 'sendBeacon').mockReturnValue(true)
    // posthog-js drops events from bots. It reads the user agent, its brands, and
    // navigator.webdriver, and headless Chromium matches all three.
    const userAgent = navigator.userAgent.replace('HeadlessChrome', 'Chrome')
    vi.spyOn(Navigator.prototype, 'userAgent', 'get').mockReturnValue(userAgent)
    vi.spyOn(Navigator.prototype, 'webdriver', 'get').mockReturnValue(false)
    if ('userAgentData' in Navigator.prototype)
      vi.spyOn(Navigator.prototype as Navigator & { userAgentData: unknown }, 'userAgentData', 'get').mockReturnValue(undefined)
    const captured: CaptureResult[] = []
    const lastEvent = (name: string) => captured.findLast(event => event.event === name)

    const adapter = createPosthogAdapter({ enabled: false, userId: null })
    posthog.on('eventCaptured', (event: CaptureResult) => captured.push(event))
    expect(adapter.capture('disabled_event', {})).toBe(false)
    expect(adapter.getIdentityHeaders()).toBeNull()

    expect(adapter.setCaptureEnabled(true)).toBe(true)
    const firstDevice = adapter.getIdentityHeaders()?.['x-posthog-distinct-id']
    expect(firstDevice).toBeTruthy()
    adapter.registerBuildInfo({ version: '1.2.3', commit: 'abc', branch: 'main', builtOn: '2026-11-09' })
    adapter.registerFeatureFlags(['memory-sync', 'chat-migration', 'memory-sync'])
    adapter.identify('alice')
    expect(adapter.capture('checkout_started', { plan: 'pro' }, { beforeNavigation: true })).toBe(true)
    expect(lastEvent('checkout_started')?.properties).toMatchObject({
      distinct_id: 'alice',
      plan: 'pro',
      app_surface: 'web',
      app_version: '1.2.3',
      app_distribution: 'direct',
      app_deployment: 'development',
      active_feature_flags: ['chat-migration', 'memory-sync'],
    })

    // Clearing flags removes the super property without emitting any extra event.
    const countBeforeClear = captured.length
    adapter.registerFeatureFlags(null)
    expect(captured.length).toBe(countBeforeClear)
    expect(adapter.capture('after_flag_clear', {})).toBe(true)
    expect(lastEvent('after_flag_clear')?.properties).not.toHaveProperty('active_feature_flags')

    const originalUrl = window.location.href
    const pageviewsBeforeNav = captured.filter(event => event.event === '$pageview').length
    history.pushState(null, '', `${window.location.pathname}?code=private#/settings/providers?secret=1`)
    adapter.capture('navigation_metadata', {})
    history.replaceState(null, '', originalUrl)
    const navigation = lastEvent('navigation_metadata')!
    expect(JSON.stringify(navigation)).not.toContain('code=private')
    expect(JSON.stringify(navigation)).not.toContain('secret=1')
    // `reportAppLocation` runs before `stripPosthogUrlQueries`, so hash routes map onto the placeholder origin before stripping queries.
    expect(navigation.properties.$current_url).toBe('https://self-hosted.airi.moeru.ai/settings/providers')
    expect(navigation.properties.$pathname).toBe('/settings/providers')
    expect(JSON.stringify(navigation)).not.toContain(window.location.host)
    // SPA history navigation must not emit extra `$pageview` events (initial page load only).
    expect(captured.filter(event => event.event === '$pageview').length).toBe(pageviewsBeforeNav)

    adapter.resetIdentity()
    const secondDevice = adapter.getIdentityHeaders()?.['x-posthog-distinct-id']
    expect(secondDevice).toBeTruthy()
    expect(secondDevice).not.toBe(firstDevice)
    expect(secondDevice).not.toBe('alice')
    expect(adapter.capture('new_account', {})).toBe(true)
    expect(lastEvent('new_account')?.properties).toMatchObject({ distinct_id: secondDevice, app_surface: 'web', app_version: '1.2.3' })

    expect(adapter.setCaptureEnabled(false)).toBe(false)
    adapter.registerFeatureFlags(['cloud-announcements'])
    expect(adapter.capture('disabled_event', {})).toBe(false)
    expect(adapter.getIdentityHeaders()).toBeNull()
    expect(adapter.setCaptureEnabled(true)).toBe(true)
    expect(adapter.getIdentityHeaders()?.['x-posthog-distinct-id']).not.toBe(secondDevice)
    expect(adapter.capture('enabled_event', {})).toBe(true)
    expect(lastEvent('enabled_event')?.properties).toMatchObject({
      active_feature_flags: ['cloud-announcements'],
    })
    expect(captured.some(event => event.event === 'disabled_event')).toBe(false)
    expect(captured.some(event => event.event === '$opt_in')).toBe(false)
    expect(captured.some(event => event.event === '$autocapture')).toBe(false)

    // Re-initializing after a reload must clear persisted active_feature_flags until the new run resolves them.
    const reloadedAdapter = createPosthogAdapter({ enabled: true, userId: 'alice' })
    expect(reloadedAdapter.capture('after_reload', {})).toBe(true)
    expect(lastEvent('after_reload')?.properties).not.toHaveProperty('active_feature_flags')
    reloadedAdapter.setCaptureEnabled(false)
  })
})
