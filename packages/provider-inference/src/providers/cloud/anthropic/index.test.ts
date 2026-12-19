import type { ProviderExtraMethods, ProviderInstance, ProviderTranslator } from '../../../types'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerAnthropic } from './index'

const mockT = vi.fn((key: string) => key) as ProviderTranslator

interface TestConfig { apiKey?: string, baseUrl?: string }

const config = {
  apiKey: 'test-key',
  baseUrl: 'https://api.example.com/v1/',
} satisfies TestConfig

const provider: ProviderInstance = {
  model: () => ({
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
  }),
} as ProviderInstance

const providerExtra: ProviderExtraMethods<TestConfig> = {}

async function getConnectivityValidator() {
  const validators = await Promise.all(
    (providerAnthropic.validators?.validateProvider ?? []).map(create => create({ t: mockT })),
  )
  const connectivity = validators.find(validator => validator.id === 'openai-compatible:check-connectivity')

  if (!connectivity)
    throw new Error('Anthropic must expose the openai-compatible connectivity validator')

  return connectivity
}

describe('providerAnthropic connectivity validation', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('requests the models endpoint with the documented Anthropic headers', async () => {
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(fetch).toHaveBeenCalledWith('https://api.example.com/v1/models', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'Authorization': 'Bearer test-key',
      }),
    }))
  })

  // https://github.com/moeru-ai/airi/issues/3765
  // ROOT CAUSE:
  //
  // The validators sent no `anthropic-version`, so the models endpoint answered HTTP 400.
  // Only HTTP 500 and above failed, so a wrong key passed too.
  //
  // if (response.status >= 500) { errors.push(...) }
  //
  // We send `anthropic-version` and fail this provider on a rejected request.
  // if (connectivityFailureStatus(response.status)) { errors.push(...) }
  it('fails the connectivity check when the models endpoint rejects the key (Issue #3765)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'invalid x-api-key' } }), { status: 401 }),
    ))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed: HTTP 401')
  })

  // https://github.com/moeru-ai/airi/issues/3765
  it('fails the connectivity check when the models endpoint rejects the request (Issue #3765)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'anthropic-version: header is required' } }), { status: 400 }),
    ))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed: HTTP 400')
  })

  it('keeps the connectivity check green for a healthy models answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200 }),
    ))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(result.reason).toBe('')
  })

  // A gateway in front of the provider can serve chat without a models route, and a rate limit
  // is not a key problem. Neither answer proves that the key is wrong.
  it.each([404, 429])('keeps the connectivity check green on HTTP %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status })))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
  })
})
