import { describe, expect, it } from 'vitest'

import { providerOpenAIAudioSpeech } from './index'

type OpenAIAudioConfig = Parameters<typeof providerOpenAIAudioSpeech.createProvider>[0]

const context = { t: (key: string) => key }

async function checkConfig(config: OpenAIAudioConfig) {
  const validator = await providerOpenAIAudioSpeech.validators!.validateConfig![0](context)
  return await validator.validator(config, context)
}

describe('openai-audio-speech provider', () => {
  // https://github.com/moeru-ai/airi/issues/2447
  //
  // ROOT CAUSE:
  //
  // A new provider record has no `apiKey`. `config.apiKey.trim()` threw during
  // the catalog load, so the settings page got no models and no voices.
  //
  // We fixed this by reading a missing key as an empty string.
  it('creates a provider before an API key is saved (Issue #2447)', async () => {
    // The settings store passes the persisted record, which can lack the key.
    const config: Partial<OpenAIAudioConfig> = { apiKey: undefined }

    const provider = await providerOpenAIAudioSpeech.createProvider(config as OpenAIAudioConfig)

    expect(provider).toHaveProperty('speech')
  })

  // https://github.com/moeru-ai/airi/issues/2447
  //
  // ROOT CAUSE:
  //
  // `createAudioProvider` added a missing trailing slash, but the config check
  // rejected the same URL. Test Voice worked while the provider stayed invalid.
  //
  // We fixed this by removing the slash rule from the check.
  it.each([
    'http://localhost:8000/v1',
    'http://localhost:8000/v1/',
    'https://api.example.com/v1',
    '  https://api.example.com/v1  ',
  ])('accepts the absolute base URL %j (Issue #2447)', async (baseUrl) => {
    const result = await checkConfig({ apiKey: 'sk-test', baseUrl })

    expect(result.reason).toBe('')
    expect(result.valid).toBe(true)
  })

  it.each([
    'localhost:8000/v1',
    '/v1',
    'not a url',
    'http://',
    'ftp://example.com/v1/',
  ])('rejects the base URL %j', async (baseUrl) => {
    const result = await checkConfig({ apiKey: 'sk-test', baseUrl })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('Enter a full base URL that starts with http:// or https://.')
  })

  it('rejects a blank API key', async () => {
    const result = await checkConfig({ apiKey: '   ', baseUrl: 'http://localhost:8000/v1' })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('Enter an API key.')
  })

  it('rejects a blank base URL', async () => {
    const result = await checkConfig({ apiKey: 'sk-test', baseUrl: '   ' })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('Enter a base URL.')
  })
})
