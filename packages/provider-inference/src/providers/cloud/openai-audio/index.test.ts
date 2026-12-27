import { generateSpeech } from '@xsai/audio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerOpenAIAudioSpeech, providerOpenAICompatibleAudioSpeech } from './index'

type OpenAIAudioConfig = Parameters<typeof providerOpenAIAudioSpeech.createProvider>[0]

const context = { t: (key: string) => key }

async function checkConfig(config: OpenAIAudioConfig) {
  const validator = await providerOpenAIAudioSpeech.validators!.validateConfig![0](context)
  return await validator.validator(config, context)
}

function stubFetch(response: Response) {
  const requestURLs: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (request: Request) => {
    requestURLs.push(request.url)
    return response
  }))
  return requestURLs
}

afterEach(() => {
  vi.unstubAllGlobals()
})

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

  // https://github.com/moeru-ai/airi/pull/3973#discussion_r5066681420
  //
  // ROOT CAUSE:
  //
  // `normalizeBaseUrl` added the trailing slash to the end of the raw string.
  // For `/v1?api-version=2024`, the slash went into the query value, so each
  // request sent `api-version=2024/`.
  //
  // We fixed this by adding the slash to the path of the parsed URL.
  it.each([
    ['https://api.example.com/v1?api-version=2024', 'https://api.example.com/v1/audio/speech?api-version=2024'],
    ['https://api.example.com/v1/?api-version=2024', 'https://api.example.com/v1/audio/speech?api-version=2024'],
    ['http://localhost:8000/v1', 'http://localhost:8000/v1/audio/speech'],
    ['http://localhost:8000/v1/', 'http://localhost:8000/v1/audio/speech'],
  ])('sends a speech request for the base URL %j to %j', async (baseUrl, expectedURL) => {
    const requestURLs = stubFetch(new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    const provider = await providerOpenAIAudioSpeech.createProvider({ apiKey: 'sk-test', baseUrl })
    if (!('speech' in provider))
      throw new Error('The provider has no speech method')

    await generateSpeech(provider.speech('tts-1'), { input: 'Hello', voice: 'alloy' })

    expect(requestURLs).toEqual([expectedURL])
  })
})

describe('openai-compatible-audio-speech provider', () => {
  it('keeps the query of the base URL in a model list request', async () => {
    const requestURLs = stubFetch(Response.json({ data: [{ id: 'example-tts' }] }))
    const config = { apiKey: 'sk-test', baseUrl: 'https://api.example.com/v1?api-version=2024' }
    const provider = await providerOpenAICompatibleAudioSpeech.createProvider(config)

    const listedModels = await providerOpenAICompatibleAudioSpeech.extraMethods!.listModels!(config, provider)

    expect(requestURLs).toEqual(['https://api.example.com/v1/models?api-version=2024'])
    expect(listedModels.map(model => model.id)).toEqual(['example-tts'])
  })
})
