import type { SpeechProvider } from '../../../types'

import { generateSpeech } from '@xsai/audio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerAniwaffle } from './index'

const config = { apiKey: 'awp_test', baseUrl: 'https://aniwaffle.example.com/v1' }
const translate = (key: string) => key

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function checkConfig(input: typeof config) {
  const createValidator = providerAniwaffle.validators!.validateConfig![0]
  const validator = await createValidator({ t: translate })
  return await validator.validator(input, { t: translate })
}

describe('providerAniwaffle', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the OpenAI speech body to /audio/speech with the key', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([82, 73, 70, 70]), {
      headers: { 'Content-Type': 'audio/wav' },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = await providerAniwaffle.createProvider(config) as SpeechProvider

    await generateSpeech(provider.speech('waffle:0.1-flash-preview'), {
      input: 'こんにちは',
      voice: 'builtin_voice_062',
    })

    const [input, init] = fetchMock.mock.calls[0]
    const request = new Request(input, init)
    expect(request.url).toBe('https://aniwaffle.example.com/v1/audio/speech')
    expect(request.headers.get('Authorization')).toBe('Bearer awp_test')
    expect(await request.json()).toEqual({
      model: 'waffle:0.1-flash-preview',
      response_format: 'wav',
      stream_format: 'audio',
      input: 'こんにちは',
      voice: 'builtin_voice_062',
    })
  })

  it('lists the voices of the workspace', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      voices: [{ id: 'builtin_voice_062', name: 'Nagi', output_formats: ['pcm_24000', 'pcm_48000'] }],
    }))
    vi.stubGlobal('fetch', fetchMock)
    const provider = await providerAniwaffle.createProvider(config)

    const voices = await providerAniwaffle.extraMethods!.listVoices!(config, provider)

    expect(String(fetchMock.mock.calls[0][0])).toBe('https://aniwaffle.example.com/v1/voices')
    expect(voices).toEqual([{
      id: 'builtin_voice_062',
      name: 'Nagi',
      provider: 'aniwaffle',
      languages: [],
    }])
  })

  it('lists only the voices that work with Waffle', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({
      voices: [
        { id: 'waffle', output_formats: ['pcm_24000', 'pcm_48000'] },
        { id: 'without-48000', output_formats: ['pcm_24000'] },
        { id: 'without-24000', output_formats: ['pcm_48000'] },
        { id: 'without-formats' },
      ],
    })))
    const provider = await providerAniwaffle.createProvider(config)

    const voices = await providerAniwaffle.extraMethods!.listVoices!(config, provider)

    expect(voices.map(voice => voice.id)).toEqual(['waffle', 'without-formats'])
  })

  it('lists the models that the host serves', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({
      models: [{ id: 'waffle:0.1-stereo-preview', name: 'Waffle Stereo 0.1 Preview', description: 'Native stereo' }],
    })))
    const provider = await providerAniwaffle.createProvider(config)

    const models = await providerAniwaffle.extraMethods!.listModels!(config, provider)

    expect(models.map(model => model.id)).toEqual(['waffle:0.1-stereo-preview'])
  })

  it('reports the reason when the API rejects the key', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({
      code: 'unauthorized',
      detail: 'Request rejected: invalid_api_key.',
    }, 401)))

    const result = await checkConfig(config)

    expect(result.valid).toBe(false)
    expect(result.reason).toBe('Request rejected: invalid_api_key.')

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(null, 502)))
    expect((await checkConfig(config)).reason).toContain('Aniwaffle request failed: 502')
  })

  it('accepts a key that the API accepts', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({ voices: [] })))

    const result = await checkConfig(config)

    expect(result.valid).toBe(true)
  })

  it('requires a key', async () => {
    const result = await checkConfig({ ...config, apiKey: ' ' })

    expect(result.valid).toBe(false)
  })

  it.runIf(process.env.ANIWAFFLE_API_KEY)('speaks through the live API', async () => {
    const liveConfig = { apiKey: process.env.ANIWAFFLE_API_KEY!, baseUrl: process.env.ANIWAFFLE_BASE_URL || 'https://aniwaffle.com/v1/' }
    const provider = await providerAniwaffle.createProvider(liveConfig) as SpeechProvider

    // Every workspace can use the built-in voices.
    const audio = await generateSpeech(provider.speech('waffle:0.1-flash-preview'), {
      input: 'こんにちは',
      voice: 'builtin_voice_062',
    })

    expect(new TextDecoder().decode(await audio.slice(0, 4).arrayBuffer())).toBe('RIFF')
  })
})
