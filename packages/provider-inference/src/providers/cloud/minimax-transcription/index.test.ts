import { generateTranscription } from '@xsai/audio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerMinimaxTranscription } from './index'

const config = { apiKey: 'sk-test', baseUrl: 'https://api.minimax.io/v1/', language: '' }

async function readProvider(language = '') {
  const provider = await providerMinimaxTranscription.createProvider({ ...config, language })
  if (!('transcription' in provider))
    throw new Error('Expected a transcription provider')
  return provider
}

const audio = new Blob(['x'], { type: 'audio/wav' })

function lastCall(mock: { mock: { calls: unknown[][] } }) {
  const [url, init] = mock.mock.calls.at(-1) as [string, RequestInit]
  return { url, body: init.body as FormData, init }
}

describe('providerMinimaxTranscription', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // ROOT CAUSE:
  //
  // The shared transcription helper posts to the OpenAI route
  // `audio/transcriptions` and sends the language as a form field. MiniMax
  // exposes `POST /v1/speech_to_text` and reads the language from a header, so
  // an unadapted request either hits a missing route or loses the hint.
  it('rewrites the request to the MiniMax speech-to-text route', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ text: 'hola', duration: 1.2 }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await readProvider()
    const result = await generateTranscription(provider.transcription('asr-1.0'), { audio, fileName: 'a.wav' })
    expect(result.text).toBe('hola')
    const { url, body } = lastCall(fetchMock)
    expect(url).toBe('https://api.minimax.io/v1/speech_to_text')
    expect(body.get('model')).toBe('asr-1.0')
    expect(body.get('file')).toBeTruthy()
  })

  it('drops the OpenAI-only timestamp granularity field', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ text: 'hola' }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await readProvider()
    const result = await generateTranscription(provider.transcription('asr-1.0'), {
      audio,
      fileName: 'a.wav',
      providerOptions: { transcriptions: { responseFormat: 'verbose_json', timestampGranularities: ['segment'] } },
    })
    expect(result.text).toBe('hola')
    const { body } = lastCall(fetchMock)
    expect(body.get('response_format')).toBe('verbose_json')
    expect(body.get('timestamp_granularities[]')).toBeNull()
  })

  it('sends the configured language as a request header', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ text: 'hola' }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await readProvider('es')
    const result = await generateTranscription(provider.transcription('asr-1.0'), { audio, fileName: 'a.wav' })
    expect(result.text).toBe('hola')
    const { init } = lastCall(fetchMock)
    const headers = init.headers as Headers
    expect(headers.get('language')).toBe('es')
  })

  it('omits the language header so the API detects it', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ text: 'hola' }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await readProvider()
    const result = await generateTranscription(provider.transcription('asr-1.0'), { audio, fileName: 'a.wav' })
    expect(result.text).toBe('hola')
    const { init } = lastCall(fetchMock)
    expect((init.headers as Headers).get('language')).toBeNull()
  })

  // ROOT CAUSE:
  //
  // A `Request` built from a FormData body carries a `Content-Type` bound to
  // that body's multipart boundary. Forwarding it with a rebuilt body broke
  // parsing, and the API answered `400 Error when parsing request`.
  it('lets fetch rebuild the multipart boundary instead of forwarding the old one', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ text: 'hola' }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await readProvider()
    const result = await generateTranscription(provider.transcription('asr-1.0'), { audio, fileName: 'a.wav' })
    expect(result.text).toBe('hola')
    const { init } = lastCall(fetchMock)
    const headers = init.headers as Headers
    // An explicit Content-Type would pin the stale boundary and break parsing.
    expect(headers.get('content-type')).toBeNull()
    expect(headers.get('authorization')).toBe('Bearer sk-test')
  })

  it('offers the documented ASR model', async () => {
    const models = await providerMinimaxTranscription.extraMethods!.listModels!(config, await readProvider())
    expect(models.map(model => model.id)).toEqual(['asr-1.0'])
  })
})
