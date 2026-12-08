import { afterEach, describe, expect, it, vi } from 'vitest'

import { getAppDistribution, getDistributionCapabilities, isCapacitorAvailable, isCustomProvidersDisabled, isFluxPurchaseDisabled, resolveAppDeployment } from './distribution'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('distribution', () => {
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
    [{ dev: false, serverUrl: 'https://api.airi.build' }, 'official'],
    [{ dev: false, serverUrl: 'https://api.example.com' }, 'self-hosted'],
    [{ dev: false, serverUrl: 'not a url' }, 'self-hosted'],
    [{ dev: false, serverUrl: 'https://api.airi.build', pageHost: 'airi.moeru.ai' }, 'official'],
    [{ dev: false, serverUrl: 'https://api.airi.build', pageHost: 'moeru-ai-airi.static.hf.space' }, 'official'],
    [{ dev: false, serverUrl: 'https://api.airi.build', pageHost: 'airi.example.com' }, 'self-hosted'],
    [{ dev: false, serverUrl: 'https://api-dev.airi.build', pageHost: 'airi.moeru.ai' }, 'development'],
  ] as const)('reads %o as %s', (input, expected) => {
    expect(resolveAppDeployment(input)).toBe(expected)
  })
})
