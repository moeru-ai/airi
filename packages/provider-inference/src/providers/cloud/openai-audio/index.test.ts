import { generateSpeech } from '@xsai/audio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerOpenAIAudioSpeech, providerOpenAICompatibleAudioSpeech } from './index'

type OpenAIAudioConfig = Parameters<typeof providerOpenAIAudioSpeech.createProvider>[0]

const API_KEY_REQUIRED_ERROR_KEY = 'settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.errors.api-key-required'
const BASE_URL_REQUIRED_ERROR_KEY = 'settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.errors.base-url-required'
const BASE_URL_INVALID_ERROR_KEY = 'settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.errors.base-url-invalid'

const context = { t: (key: string) => key }

async function checkConfig(config: OpenAIAudioConfig, customContext = context) {
  const validator = await providerOpenAIAudioSpeech.validators!.validateConfig![0](customContext)
  return await validator.validator(config, customContext)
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
  it.each([
    providerOpenAIAudioSpeech,
    providerOpenAICompatibleAudioSpeech,
  ])('creates the $id provider before an API key is saved (Issue #2447)', async (definition) => {
    // The settings store passes the persisted record, which can lack the key.
    const config: Partial<OpenAIAudioConfig> = { apiKey: undefined }

    const provider = await definition.createProvider(config as OpenAIAudioConfig)
    if (!('speech' in provider))
      throw new Error('The provider has no speech method')

    expect(provider.speech('gpt-realtime-2.1-mini')).toBeDefined()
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

  // https://github.com/moeru-ai/airi/pull/3973#discussion_r5105066069
  //
  // ROOT CAUSE:
  //
  // WHATWG `new URL` parses `http:/v1` and `http:///v1` as `http://v1/`, so
  // checking only `url.protocol` accepted missing-authority URLs.
  //
  // We fixed this by requiring an explicit `http(s)://` authority and host.
  it.each([
    'localhost:8000/v1',
    '/v1',
    'not a url',
    'http://',
    'http:/v1',
    'https:/v1',
    'http:v1',
    'http:///v1',
    'http://\\v1',
    'ftp://example.com/v1/',
  ])('rejects the base URL %j', async (baseUrl) => {
    const result = await checkConfig({ apiKey: 'sk-test', baseUrl })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe(BASE_URL_INVALID_ERROR_KEY)
    expect(result.reasonKey).toBe(BASE_URL_INVALID_ERROR_KEY)
  })

  it('rejects a blank API key', async () => {
    const result = await checkConfig({ apiKey: '   ', baseUrl: 'http://localhost:8000/v1' })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe(API_KEY_REQUIRED_ERROR_KEY)
    expect(result.reasonKey).toBe(API_KEY_REQUIRED_ERROR_KEY)
  })

  it('rejects a blank base URL', async () => {
    const result = await checkConfig({ apiKey: 'sk-test', baseUrl: '   ' })

    expect(result.valid).toBe(false)
    expect(result.reason).toBe(BASE_URL_REQUIRED_ERROR_KEY)
    expect(result.reasonKey).toBe(BASE_URL_REQUIRED_ERROR_KEY)
  })

  // https://github.com/moeru-ai/airi/pull/3973#discussion_r5078518649
  //
  // ROOT CAUSE:
  //
  // `createAudioValidators` built error messages from fixed English strings
  // and returned an empty `reasonKey`. A non-English locale showed English
  // text in the Basic section alert.
  //
  // We fixed this by reading each validation message through `t` with keys
  // in `packages/i18n` and setting `errorKey` and `reasonKey`.
  it('translates validation errors with the supplied translator', async () => {
    const messages: Record<string, string> = {
      [API_KEY_REQUIRED_ERROR_KEY]: 'Translated API key error',
      [BASE_URL_REQUIRED_ERROR_KEY]: 'Translated base URL error',
      [BASE_URL_INVALID_ERROR_KEY]: 'Translated invalid base URL error',
    }
    const localizedContext = { t: (key: string) => messages[key] ?? key }

    const singleResult = await checkConfig({ apiKey: 'sk-test', baseUrl: 'localhost:8000/v1' }, localizedContext)
    expect(singleResult.valid).toBe(false)
    expect(singleResult.reason).toBe('Translated invalid base URL error')
    expect(singleResult.reasonKey).toBe(BASE_URL_INVALID_ERROR_KEY)
    expect(singleResult.errors[0]?.errorKey).toBe(BASE_URL_INVALID_ERROR_KEY)

    const multiResult = await checkConfig({ apiKey: '   ', baseUrl: '   ' }, localizedContext)
    expect(multiResult.valid).toBe(false)
    expect(multiResult.reason).toBe('Translated API key error\nTranslated base URL error')
    expect(multiResult.reasonKey).toBe('')
    expect(multiResult.errors.map(item => item.errorKey)).toEqual([
      API_KEY_REQUIRED_ERROR_KEY,
      BASE_URL_REQUIRED_ERROR_KEY,
    ])
  })
})

describe('openai-compatible-audio-speech provider', () => {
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
    const provider = await providerOpenAICompatibleAudioSpeech.createProvider({ apiKey: 'sk-test', baseUrl })
    if (!('speech' in provider))
      throw new Error('The provider has no speech method')

    await generateSpeech(provider.speech('tts-1'), { input: 'Hello', voice: 'alloy' })

    expect(requestURLs).toEqual([expectedURL])
  })

  it('keeps the query of the base URL in a model list request', async () => {
    const requestURLs = stubFetch(Response.json({ data: [{ id: 'example-tts' }] }))
    const config = { apiKey: 'sk-test', baseUrl: 'https://api.example.com/v1?api-version=2024' }
    const provider = await providerOpenAICompatibleAudioSpeech.createProvider(config)

    const listedModels = await providerOpenAICompatibleAudioSpeech.extraMethods!.listModels!(config, provider)

    expect(requestURLs).toEqual(['https://api.example.com/v1/models?api-version=2024'])
    expect(listedModels.map(model => model.id)).toEqual(['example-tts'])
  })
})
