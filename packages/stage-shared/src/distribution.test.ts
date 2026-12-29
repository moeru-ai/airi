import { afterEach, describe, expect, it, vi } from 'vitest'

import { getAppDistribution, getDistributionCapabilities, isCapacitorAvailable, isCustomProvidersDisabled, isFluxPurchaseDisabled, isSettingsPathAllowed, resolveAppDeployment } from './distribution'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('distribution', () => {
  it.each([
    '/settings/providers',
    '/settings/providers/artistry/comfyui',
    '/v2/settings/providers/edit/openai',
    '/settings/modules/web-search',
    '/settings/modules/artistry',
    '/settings/modules/mcp',
    '/settings/modules/messaging-discord',
    '/settings/modules/home-assistant',
    '/settings/modules/new-service',
    '/settings/modules/memory-short-term',
    '/settings/connection',
    '/settings/flux',
    '/settings/data/migrate',
    '/settings/system/developer',
    '/devtools/plugins',
  ])('does not expose %s in Steam', (path) => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    expect(isSettingsPathAllowed(path)).toBe(false)
    vi.stubEnv('VITE_DISTRIBUTION', 'direct')
    expect(isSettingsPathAllowed(path)).toBe(true)
  })

  it.each([
    '/settings',
    '/settings/modules',
    '/settings/modules/hearing/transcriber',
    '/settings/modules/speech',
    '/settings/memory',
    '/settings/modules/memory-long-term-memories',
    '/settings/modules/memory-long-term-recipes',
    '/settings/account',
    '/settings/airi-card/example/edit',
  ])('keeps %s in Steam', (path) => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    expect(isSettingsPathAllowed(path)).toBe(true)
  })

  it('treats a build without a value as a direct build that can sell', () => {
    vi.stubEnv('VITE_DISTRIBUTION', undefined)

    expect(getAppDistribution()).toBe('direct')
    expect(isFluxPurchaseDisabled()).toBe(false)
    expect(isCapacitorAvailable()).toBe(true)
    expect(isCustomProvidersDisabled()).toBe(false)
  })

  it('turns off checkout and custom providers on Steam', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')

    expect(getAppDistribution()).toBe('steam')
    expect(getDistributionCapabilities()).toEqual({ outsideCheckout: false, customProviders: false })
    expect(isFluxPurchaseDisabled()).toBe(true)
    expect(isCapacitorAvailable()).toBe(false)
    expect(isCustomProvidersDisabled()).toBe(true)
  })
})

describe('resolveAppDeployment', () => {
  it.each([
    [{ dev: true, serverUrl: 'https://api.airi.build' }, 'development'],
    [{ dev: false, serverUrl: 'https://api-dev.airi.build' }, 'development'],
    [{ dev: false, serverUrl: 'https://api.airi.build' }, 'hosted'],
    [{ dev: false, serverUrl: 'https://api.example.com' }, 'self-hosted'],
    [{ dev: false, serverUrl: 'not a url' }, 'self-hosted'],
    [{ dev: false, serverUrl: 'https://api.airi.build', pageHost: 'airi.moeru.ai' }, 'hosted'],
    [{ dev: false, serverUrl: 'https://api.airi.build', pageHost: 'moeru-ai-airi.static.hf.space' }, 'hosted'],
    [{ dev: false, serverUrl: 'https://api.airi.build', pageHost: 'airi.example.com' }, 'self-hosted'],
    [{ dev: false, serverUrl: 'https://api-dev.airi.build', pageHost: 'airi.moeru.ai' }, 'development'],
  ] as const)('reads %o as %s', (input, expected) => {
    expect(resolveAppDeployment(input)).toBe(expected)
  })
})
