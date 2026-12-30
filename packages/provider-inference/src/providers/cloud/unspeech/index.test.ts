import type { SpeechProvider } from '../../../types'

import { generateSpeech } from '@xsai/audio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerFishAudioSpeech } from './index'

const config = { apiKey: ' test-key ', baseUrl: 'https://unspeech.example.com/v1/' }
const { listModelCatalog, listVoices, voiceCatalogConfig } = providerFishAudioSpeech.extraMethods!

function stubFetch(respond: () => Response) {
  const fetchMock = vi.fn<typeof fetch>(async () => respond())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function sentRequest(fetchMock: ReturnType<typeof stubFetch>) {
  const [input, init] = fetchMock.mock.lastCall!
  return new Request(input, init)
}

async function readVoices(signal?: AbortSignal) {
  return await listVoices!(config, await providerFishAudioSpeech.createProvider(config), undefined, signal)
}

async function validateConfig(value: { apiKey: string, baseUrl: string }) {
  const context = { t: (key: string) => key }
  const validator = await providerFishAudioSpeech.validators!.validateConfig![0](context)
  return await validator.validator(value, context)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fish audio speech synthesis', () => {
  async function synthesize(latency: string | undefined, options?: Record<string, unknown>) {
    const fetchMock = stubFetch(() => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    const provider = await providerFishAudioSpeech.createProvider({ ...config, latency } as typeof config) as SpeechProvider
    await generateSpeech(provider.speech('s2.1-pro', options), { input: 'Hello.', voice: 'public-voice-id' })
    return sentRequest(fetchMock)
  }

  it('sends the prefixed model, the voice, and only the latency of the saved config', async () => {
    const request = await synthesize('balanced', { latency: 'low', voiceSettings: { pitch: 0, speed: 1 } })

    expect(request.url).toBe('https://unspeech.example.com/v1/audio/speech')
    expect(request.headers.get('Authorization')).toBe('Bearer test-key')
    const body = await request.json()
    expect(body).toMatchObject({ input: 'Hello.', model: 'fishaudio/s2.1-pro', voice: 'public-voice-id' })
    expect(body.extra_body).toEqual({ latency: 'low' })
    expect(body).not.toHaveProperty('latency')
    expect(body).not.toHaveProperty('voiceSettings')
  })

  it.each([
    ['normal', 'normal'],
    [undefined, 'balanced'],
    ['fastest', 'balanced'],
  ])('resolves the configured latency %s to %s', async (latency, expected) => {
    const body = await (await synthesize(latency)).json()

    expect(body.extra_body).toEqual({ latency: expected })
  })

  it('stops the request when the caller aborts', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      new Request(input, init).signal.throwIfAborted()
      return new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } })
    }))
    const provider = await providerFishAudioSpeech.createProvider(config) as SpeechProvider

    await expect(generateSpeech(provider.speech('s2.1-pro'), {
      input: 'Hello.',
      signal: AbortSignal.abort(),
      voice: 'public-voice-id',
    })).rejects.toThrow()
  })
})

describe('fish audio speech catalogs', () => {
  it('lists the current models without the retired s1', async () => {
    const { defaultModel, models } = await listModelCatalog!(config, await providerFishAudioSpeech.createProvider(config))

    expect(defaultModel).toBe('s2.1-pro')
    expect(models.map(({ id }) => id)).toEqual(['s2.1-pro', 's2-pro', 'drama-3'])
  })

  it('maps the voices of the account', async () => {
    const languages = [{ code: 'en', title: 'English' }]
    const fetchMock = stubFetch(() => Response.json({
      voices: [{
        id: 'cloned-voice',
        name: 'My clone',
        description: 'Calm narrator',
        labels: { gender: 'female' },
        languages,
        preview_audio_url: 'https://example.com/preview.mp3',
      }],
    }))
    const controller = new AbortController()

    const voices = await readVoices(controller.signal)

    expect(voices).toEqual([{
      id: 'cloned-voice',
      name: 'My clone',
      provider: 'fish-audio-speech',
      description: 'Calm narrator',
      previewURL: 'https://example.com/preview.mp3',
      languages,
      gender: 'female',
    }])
    const request = sentRequest(fetchMock)
    expect(request.url).toBe('https://unspeech.example.com/api/voices?provider=fishaudio&self=true')
    expect(request.headers.get('Authorization')).toBe('Bearer test-key')
    expect(fetchMock.mock.lastCall![1]?.signal).toBe(controller.signal)
  })

  it('returns an empty catalog for an account without its own voices', async () => {
    stubFetch(() => Response.json({ voices: null }))

    expect(await readVoices()).toEqual([])
  })

  it('reports a rejected key instead of an empty catalog', async () => {
    stubFetch(() => new Response('invalid api key', { status: 401 }))

    await expect(readVoices()).rejects.toThrow('invalid api key')
  })

  it('keeps the latency out of the catalog identity', () => {
    expect(voiceCatalogConfig!({ ...config, latency: 'low' })).toEqual(config)
  })
})

describe('fish audio speech validation', () => {
  it.each([
    [{ apiKey: '', baseUrl: config.baseUrl }, 'API key is required.'],
    [{ apiKey: 'key', baseUrl: 'unspeech.example.com' }, 'Base URL is not absolute.'],
    [{ apiKey: 'key', baseUrl: 'https://unspeech.example.com/v1' }, 'Base URL must end with a trailing slash (/).'],
  ])('rejects %o', async (value, reason) => {
    const result = await validateConfig(value)

    expect(result.valid).toBe(false)
    expect(result.reason).toContain(reason)
  })

  it('accepts a key with the default base URL', async () => {
    expect((await validateConfig({ apiKey: 'key', baseUrl: 'https://unspeech.hyp3r.link/v1/' })).valid).toBe(true)
  })
})
