import type { SpeechProvider } from '@xsai-ext/providers/utils'

import { generateSpeech } from '@xsai/generate-speech'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerBosonAISpeech } from './index'

const listModels = providerBosonAISpeech.extraMethods!.listModels!
const listVoices = providerBosonAISpeech.extraMethods!.listVoices!

const config = { apiKey: 'bai-test', baseUrl: 'https://api.boson.ai/v1' }

/**
 * The shape of `GET models`. The API lists the models of each task in no
 * order, and it can list one model two times.
 */
const MODEL_LIST_BODY = {
  object: 'list',
  data: [
    { id: 'higgs-tts-v3', object: 'model' },
    { id: 'higgs-realtime-1.5', object: 'model' },
    { id: 'higgs-stt-3.1', object: 'model' },
    { id: 'higgs-tts-3.1', object: 'model' },
    { id: 'higgs-realtime-tts', object: 'model' },
    { id: 'higgs-tts-v3', object: 'model' },
  ],
}

/**
 * The shape of `GET audio/voices?model=`, by model. A preset voice has
 * `is_public`, and the newer model has voices that the older model lacks. The
 * names and IDs are fixtures.
 */
const VOICE_LIST_BODIES: Record<string, unknown> = {
  'higgs-tts-3.1': {
    object: 'list',
    data: [
      { voice_id: 'adam', title: null, is_public: true, created_at: null, builtin: true },
      { voice_id: 'chloe', title: 'Chloe', is_public: true, created_at: '2026-01-01T00:00:00+00:00' },
      { voice_id: 'voice_abc123', title: 'Example cloned voice', is_public: false, created_at: '2026-01-02T00:00:00+00:00' },
    ],
  },
  'higgs-tts-v3': {
    object: 'list',
    data: [
      { voice_id: 'chloe', title: 'Chloe', is_public: true, created_at: '2026-01-01T00:00:00+00:00' },
      { voice_id: 'voice_abc123', title: 'Example cloned voice', is_public: false, created_at: '2026-01-02T00:00:00+00:00' },
    ],
  },
}

/** The API answers a rejected key with this shape and HTTP 401. The message is shortened. */
const INVALID_KEY_BODY = {
  error: { message: 'You didn\'t provide a valid API key.', type: 'authentication_error', code: 'invalid_api_key' },
}

/**
 * The documented shape for an account with no credit, sent with HTTP 429.
 * The API sends a rate limit with the same status. The message text is a
 * fixture.
 */
const NO_CREDIT_BODY = {
  error: { message: 'You exceeded your current quota.', type: 'insufficient_quota' },
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function audioResponse() {
  return new Response(new Uint8Array([0x49, 0x44, 0x33]), {
    status: 200,
    headers: { 'Content-Type': 'audio/mpeg' },
  })
}

/** Answers the two list endpoints as the API does. */
function stubCatalogApi(models: unknown = MODEL_LIST_BODY) {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/models')
      return jsonResponse(models)

    return jsonResponse(VOICE_LIST_BODIES[url.searchParams.get('model') ?? ''] ?? { object: 'list', data: [] })
  })
  vi.stubGlobal('fetch', fetchMock)

  return fetchMock
}

/** Runs the adapter the way the provider store does, with a real instance. */
async function readModels() {
  const provider = await providerBosonAISpeech.createProvider(config)

  return await listModels(config, provider, { t: (key: string) => key })
}

/** Runs the adapter the way the provider store does, with a real instance. */
async function readVoices(signal?: AbortSignal) {
  const provider = await providerBosonAISpeech.createProvider(config)

  return await listVoices(config, provider, undefined, signal)
}

/** Sends a synthesis request through the shared generator, as the Speech module does. */
async function synthesize(model: string) {
  const provider = await providerBosonAISpeech.createProvider(config) as SpeechProvider

  return await generateSpeech({
    ...provider.speech(model),
    input: 'Hello',
    voice: 'chloe',
  })
}

async function validateConfig(providerConfig: { apiKey: string, baseUrl?: string }) {
  const context = { t: (key: string) => key }
  const validator = await providerBosonAISpeech.validators!.validateConfig![0](context)

  return await validator.validator(providerConfig, context)
}

describe('providerBosonAISpeech model catalog', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reads the model list with the configured key', async () => {
    const fetchMock = stubCatalogApi()

    await readModels()

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.boson.ai/v1/models')
    expect(fetchMock.mock.calls[0]![1]?.headers).toEqual({ Authorization: 'Bearer bai-test' })
  })

  it('lists each speech model one time, and no model of another task', async () => {
    stubCatalogApi()

    const models = await readModels()

    expect(models.map(model => model.id)).toEqual(['higgs-tts-3.1', 'higgs-tts-v3'])
  })

  it('lists the higher version first', async () => {
    stubCatalogApi({
      data: [
        { id: 'higgs-tts-preview' },
        { id: 'higgs-tts-v3' },
        { id: 'higgs-tts-3.1-release' },
        { id: 'higgs-tts-10' },
        { id: 'higgs-tts-3.1' },
        { id: 'higgs-tts-3.2' },
      ],
    })

    const models = await readModels()

    expect(models.map(model => model.id)).toEqual([
      'higgs-tts-10',
      'higgs-tts-3.2',
      'higgs-tts-3.1',
      'higgs-tts-3.1-release',
      'higgs-tts-v3',
      'higgs-tts-preview',
    ])
  })

  it('lists no models without a key, and sends no request', async () => {
    const fetchMock = stubCatalogApi()
    const provider = await providerBosonAISpeech.createProvider(config)

    const models = await listModels({ apiKey: ' ' }, provider, { t: (key: string) => key })

    expect(models).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports the API message when the account rejects the key', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(INVALID_KEY_BODY, 401)))

    await expect(readModels()).rejects.toHaveProperty('message', 'You didn\'t provide a valid API key.')
  })
})

describe('providerBosonAISpeech voice catalog', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reads the voice list of each speech model with the configured key', async () => {
    const fetchMock = stubCatalogApi()

    await readVoices()

    expect(fetchMock.mock.calls.map(call => String(call[0]))).toEqual([
      'https://api.boson.ai/v1/models',
      'https://api.boson.ai/v1/audio/voices?model=higgs-tts-3.1',
      'https://api.boson.ai/v1/audio/voices?model=higgs-tts-v3',
    ])
    for (const call of fetchMock.mock.calls)
      expect(call[1]?.headers).toEqual({ Authorization: 'Bearer bai-test' })
  })

  // The models do not have the same voices. The settings pages filter the
  // list by the models that each voice names.
  it('names the models of each voice', async () => {
    stubCatalogApi()

    const voices = await readVoices()

    expect(voices.map(voice => ({ id: voice.id, models: voice.compatibleModels }))).toEqual([
      { id: 'voice_abc123', models: ['higgs-tts-3.1', 'higgs-tts-v3'] },
      { id: 'adam', models: ['higgs-tts-3.1'] },
      { id: 'chloe', models: ['higgs-tts-3.1', 'higgs-tts-v3'] },
    ])
  })

  it('lists the voices of the account before the preset voices', async () => {
    stubCatalogApi()

    const voices = await readVoices()

    expect(voices.map(voice => voice.name)).toEqual(['Example cloned voice', 'adam', 'Chloe'])
  })

  it('lists no voices when the API lists no speech model', async () => {
    stubCatalogApi({ object: 'list', data: [{ id: 'higgs-stt-3.1' }] })

    await expect(readVoices()).resolves.toEqual([])
  })

  // An empty selector does not name the cause. Each failed request must
  // reach the user as an error.
  it('reports the API message when the account rejects the key', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(INVALID_KEY_BODY, 401)))

    await expect(readVoices()).rejects.toHaveProperty('message', 'You didn\'t provide a valid API key.')
  })

  it('reports the network error when the API is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      throw new TypeError('Failed to fetch')
    }))

    await expect(readVoices()).rejects.toHaveProperty('message', 'Cannot reach Boson AI: Failed to fetch')
  })

  it('reports the API message of a server error', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('/models'))
        return jsonResponse(MODEL_LIST_BODY)

      return jsonResponse({ error: { message: 'Internal error' } }, 503)
    }))

    await expect(readVoices()).rejects.toHaveProperty('message', 'Internal error')
  })

  it('reports the API message of a rate limit', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(NO_CREDIT_BODY, 429)))

    await expect(readVoices()).rejects.toHaveProperty('message', 'You exceeded your current quota.')
  })

  it('rejects when the request owner aborts the request', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      controller.abort()
      init?.signal?.throwIfAborted()
      return jsonResponse({ data: [] })
    }))

    await expect(readVoices(controller.signal)).rejects.toThrow()
  })
})

describe('providerBosonAISpeech synthesis', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends an OpenAI speech request to the configured endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => audioResponse())
    vi.stubGlobal('fetch', fetchMock)

    const audio = await synthesize('higgs-tts-3.1')

    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('https://api.boson.ai/v1/audio/speech')
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer bai-test')
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'higgs-tts-3.1', input: 'Hello', voice: 'chloe' })
    expect(audio.byteLength).toBe(3)
  })

  // A new account has no credit until the user claims the trial credit. The
  // API message is the only text that tells the user this cause.
  it('reports the API message of a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(NO_CREDIT_BODY, 429)))

    await expect(synthesize('higgs-tts-3.1')).rejects.toHaveProperty('message', 'You exceeded your current quota.')
  })

  it('reports the HTTP status when a failed request has no API message', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' })))

    await expect(synthesize('higgs-tts-3.1')).rejects.toHaveProperty('message', 'Boson AI request failed: 502 Bad Gateway')
  })
})

describe('providerBosonAISpeech credential validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rejects an empty key without a request', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)

    const result = await validateConfig({ apiKey: ' ' })

    expect(result.valid).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a key that the account refuses', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(INVALID_KEY_BODY, 401)))

    const result = await validateConfig(config)

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('You didn\'t provide a valid API key.')
  })

  it('accepts a key that the account accepts', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({ data: [] })))

    const result = await validateConfig(config)

    expect(result.valid).toBe(true)
  })

  // The provider store keeps a failed check until the key changes. A rate
  // limit ends, so it must not mark a correct key as wrong.
  it('accepts a key when the API limits the request rate', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(NO_CREDIT_BODY, 429)))

    const result = await validateConfig(config)

    expect(result.valid).toBe(true)
  })

  it('rejects a key that has no permission', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({ error: { message: 'This key has no access.' } }, 403)))

    const result = await validateConfig(config)

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('This key has no access.')
  })

  // An unreachable API says nothing about the key, so the settings page must
  // not mark a correct key as wrong while the user is offline.
  it('accepts a key when the API is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      throw new TypeError('Failed to fetch')
    }))

    const result = await validateConfig(config)

    expect(result.valid).toBe(true)
  })
})
