import type { SpeechModelOptions } from '@xsai/audio'

import { toWavFromPCM16 } from '@proj-airi/audio/encoding'
import { generateSpeech } from '@xsai/audio'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerOpenRouterAudioSpeech } from './index'

const config = {
  apiKey: 'test-key',
  baseUrl: 'https://openrouter.example.com/v1/',
}

function jsonResponse(data: unknown) {
  return new Response(JSON.stringify({ data }), {
    headers: { 'Content-Type': 'application/json' },
  })
}

function model(id: string, name = id, modality = 'speech') {
  return {
    id,
    name,
    description: `${name} description`,
    context_length: 1024,
    architecture: { output_modalities: [modality] },
    endpoints: [modality === 'speech' ? '/api/v1/audio/speech' : '/api/v1/chat/completions'],
  }
}

function mockCatalog(synthesize: typeof fetch, models = [
  model('heygen/heygen-voice-1-turbo'),
  model('minimax/speech-2.8-hd'),
  model('openai/gpt-audio-mini', 'GPT Audio Mini', 'audio'),
]) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/models'))
      return jsonResponse(models)
    return synthesize(input, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function chatResponse(chunks = [Uint8Array.from([1, 0, 2, 0])]) {
  const events = chunks.map(chunk => ({ choices: [{ delta: { audio: { data: btoa(String.fromCharCode(...chunk)) } } }] }))
  return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function getSpeechModel(
  provider: Awaited<ReturnType<typeof providerOpenRouterAudioSpeech.createProvider>>,
  modelId: string,
  extraOptions?: Record<string, unknown>,
) {
  if (!('speech' in provider))
    throw new Error('OpenRouter audio provider has no speech method')

  return provider.speech(modelId, extraOptions)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('openRouter speech model catalog', () => {
  // https://github.com/moeru-ai/airi/issues/3456
  // ROOT CAUSE:
  //
  // The audio-only query excluded dedicated speech models. One combined query discovers both output modalities.
  it('regression for Issue #3456: lists speech models and keeps chat-audio models', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input))
      if (url.searchParams.get('output_modalities') === 'speech,audio') {
        return jsonResponse([
          model('heygen/heygen-voice-1-turbo', 'HeyGen Voice Turbo'),
          model('openai/gpt-audio-mini', 'GPT Audio Mini', 'audio'),
        ])
      }

      return new Response('Unexpected models request', { status: 400 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const listModels = providerOpenRouterAudioSpeech.extraMethods?.listModels
    if (!listModels)
      throw new Error('OpenRouter audio provider has no model catalog')

    const models = await listModels(config, provider)

    expect(models.map(({ id }) => id)).toEqual([
      'heygen/heygen-voice-1-turbo',
      'openai/gpt-audio-mini',
    ])
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.lastCall?.[0])).toBe(`${config.baseUrl}models?output_modalities=speech,audio`)
    expect(fetchMock.mock.lastCall?.[1]?.method ?? 'GET').toBe('GET')
  })
})

describe('openRouter speech voice catalog', () => {
  // https://github.com/moeru-ai/airi/issues/3456
  // ROOT CAUSE:
  //
  // The fixed OpenAI list leaked across models. We now use each model's supported_voices.
  it('regression for Issue #3456: lists model voices and leaves models without listed voices empty', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse([
      { ...model('heygen/heygen-voice-1-turbo'), supported_voices: ['nadine', 'tabitha'] },
      model('fish-audio/s2.1-pro-free:free'),
    ]))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const listVoices = providerOpenRouterAudioSpeech.extraMethods?.listVoices
    if (!listVoices)
      throw new Error('OpenRouter audio provider has no voice catalog')
    const heygenVoices = await listVoices(config, provider, 'heygen/heygen-voice-1-turbo')
    const fishVoices = await listVoices(config, provider, 'fish-audio/s2.1-pro-free:free')

    expect(heygenVoices.map(({ id }) => id)).toEqual(['nadine', 'tabitha'])
    expect(heygenVoices.every(voice => voice.compatibleModels?.includes('heygen/heygen-voice-1-turbo'))).toBe(true)
    expect(fishVoices).toEqual([])
  })
})

const listModels = providerOpenRouterAudioSpeech.extraMethods!.listModels!
const listVoices = providerOpenRouterAudioSpeech.extraMethods!.listVoices!

async function synthesize(
  modelId: string,
  options: Partial<SpeechModelOptions> & { headers?: HeadersInit } = {},
  expectedContentType?: string,
) {
  const { headers, ...speechOptions } = options
  const provider = await providerOpenRouterAudioSpeech.createProvider(config)
  let speechModel = getSpeechModel(provider, modelId, headers ? { headers } : undefined)
  if (expectedContentType !== undefined) {
    const inner = speechModel
    speechModel = async (requestOptions) => {
      const response = await inner(requestOptions)
      expect(response.headers.get('Content-Type')).toBe(expectedContentType)
      return response
    }
  }

  const audio = await generateSpeech(speechModel, {
    input: 'Hello.',
    voice: 'test-voice',
    ...speechOptions,
  })
  return audio.arrayBuffer()
}

describe('openRouter discovered capabilities', () => {
  it('uses one model entry for voices and prefers its speech endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse([{
      ...model('openai/gpt-audio-mini', 'Speech and chat entry'),
      architecture: { output_modalities: ['speech', 'audio'] },
      endpoints: ['/api/v1/audio/speech', '/api/v1/chat/completions'],
      supported_voices: ['voice-a'],
    }]))
    vi.stubGlobal('fetch', fetchMock)
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const models = await listModels(config, provider)
    const voices = await listVoices(config, provider, 'openai/gpt-audio-mini')

    expect(models.map(entry => entry.id)).toEqual(['openai/gpt-audio-mini'])
    expect(models[0]?.name).toBe('Speech and chat entry')
    expect(voices.map(entry => entry.id)).toEqual(['voice-a'])

    fetchMock.mockImplementation(async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    await generateSpeech(getSpeechModel(provider, 'openai/gpt-audio-mini'), { input: 'Hello.', voice: 'voice-a' })
    expect(String(fetchMock.mock.lastCall?.[0])).toBe(`${config.baseUrl}audio/speech`)
  })

  it('excludes music and unsupported audio models and respects advertised endpoints', async () => {
    mockCatalog(vi.fn(), [
      model('google/lyria-3-pro-preview', 'Music', 'audio'),
      model('example/new-audio', 'Unknown audio', 'audio'),
      { ...model('example/incompatible-speech'), endpoints: ['/api/v1/chat/completions'] },
      { ...model('openai/gpt-audio', 'Chat', 'audio'), endpoints: ['/api/v1/audio/speech'] },
      model('example/dedicated-speech'),
      model('openai/gpt-audio-mini', 'Chat', 'audio'),
    ])
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const models = await listModels(config, provider)

    expect(models.map(entry => entry.id)).toEqual(['example/dedicated-speech', 'openai/gpt-audio-mini'])
  })

  it('routes each selected model independently on the same provider instance', async () => {
    const upstream = vi.fn<typeof fetch>(async input => new URL(String(input)).pathname.endsWith('/chat/completions')
      ? chatResponse()
      : new Response('mp3-bytes', { headers: { 'Content-Type': 'audio/mpeg' } }))
    mockCatalog(upstream, [model('openai/gpt-4o-mini-tts-2025-12-15'), model('openai/gpt-audio-mini', 'Chat', 'audio')])
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const speech = await (await generateSpeech(getSpeechModel(provider, 'openai/gpt-4o-mini-tts-2025-12-15'), { input: 'Hello.', voice: 'test-voice' })).arrayBuffer()
    const chat = await (await generateSpeech(getSpeechModel(provider, 'openai/gpt-audio-mini'), { input: 'Hello.', voice: 'alloy' })).arrayBuffer()

    expect(new TextDecoder().decode(speech)).toBe('mp3-bytes')
    expect(new TextDecoder().decode(chat.slice(0, 4))).toBe('RIFF')
    expect(upstream.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/v1/audio/speech', '/v1/chat/completions'])
    expect(upstream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)).toEqual(['openai/gpt-4o-mini-tts-2025-12-15', 'openai/gpt-audio-mini'])
  })

  it('rejects an undiscovered model before synthesis instead of guessing from its name', async () => {
    const upstream = vi.fn<typeof fetch>()
    mockCatalog(upstream)
    await expect(synthesize('example/unknown-tts')).rejects.toThrow('does not advertise')
    expect(upstream).not.toHaveBeenCalled()
  })
})

describe('openRouter voice policy', () => {
  // https://github.com/moeru-ai/airi/issues/3456
  // ROOT CAUSE:
  //
  // OpenRouter omits voice metadata for both supported chat-audio models.
  // The supported OpenAI voice list applies only to these models when metadata is missing.
  it.each([
    { id: 'openai/gpt-audio', supportedVoices: null },
    { id: 'openai/gpt-audio', supportedVoices: undefined },
    { id: 'openai/gpt-audio-mini', supportedVoices: null },
    { id: 'openai/gpt-audio-mini', supportedVoices: undefined },
  ])('preserves the 13 chat voices for $id with $supportedVoices metadata', async ({ id, supportedVoices }) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse([
      { ...model(id, id, 'audio'), supported_voices: supportedVoices },
    ])))
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const voices = await listVoices(config, provider, id)

    expect(voices.map(voice => voice.id)).toEqual([
      'alloy',
      'ash',
      'ballad',
      'coral',
      'echo',
      'fable',
      'onyx',
      'nova',
      'sage',
      'shimmer',
      'verse',
      'marin',
      'cedar',
    ])
    expect(voices.every(voice => voice.compatibleModels?.includes(id))).toBe(true)
  })

  it.each([{ supportedVoices: [] }, { supportedVoices: ['api-voice'] }])('honors an explicit chat voice catalog: $supportedVoices', async ({ supportedVoices }) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse([
      { ...model('openai/gpt-audio', 'Chat', 'audio'), supported_voices: supportedVoices },
    ])))
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    expect((await listVoices(config, provider, 'openai/gpt-audio')).map(voice => voice.id)).toEqual(supportedVoices)
  })

  it.each([{ supportedVoices: undefined }, { supportedVoices: null }, { supportedVoices: [] }])('keeps dedicated speech voices empty for $supportedVoices metadata', async ({ supportedVoices }) => {
    const ids = ['fish-audio/s2.1-pro-free:free', 'openai/gpt-audio']
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse(
      ids.map(id => ({ ...model(id), supported_voices: supportedVoices })),
    )))
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    for (const id of ids)
      expect(await listVoices(config, provider, id)).toEqual([])
  })

  it('accepts an explicit Fish voice when its catalog is empty', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    mockCatalog(upstream, [model('fish-audio/s2.1-pro-free:free')])
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    expect(await listVoices(config, provider, 'fish-audio/s2.1-pro-free:free')).toEqual([])

    await generateSpeech(getSpeechModel(provider, 'fish-audio/s2.1-pro-free:free'), {
      input: 'Hello.',
      voice: 'custom-fish-voice',
    })
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body)).voice).toBe('custom-fish-voice')
  })
})

describe('openRouter generateSpeech boundary', () => {
  it('preserves MP3 bytes, speech parameters, authentication, attribution, and caller headers', async () => {
    const audio = Uint8Array.from([0x49, 0x44, 0x33, 0, 255, 128, 1])
    const upstream = vi.fn<typeof fetch>(async () => new Response(audio, { headers: { 'Content-Type': 'audio/mpeg' } }))
    const requests = mockCatalog(upstream)
    const bytes = await synthesize('minimax/speech-2.8-hd', {
      voice: 'English_Graceful_Lady',
      providerOptions: {
        speech: {
          instructions: 'Speak softly.',
          speed: 0.9,
        },
      },
      headers: { 'X-Test': 'test-value' },
    }, 'audio/mpeg')

    expect(new Uint8Array(bytes)).toEqual(audio)
    expect(String(upstream.mock.lastCall?.[0])).toBe(`${config.baseUrl}audio/speech`)
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body))).toEqual({
      model: 'minimax/speech-2.8-hd',
      input: 'Hello.',
      voice: 'English_Graceful_Lady',
      instructions: 'Speak softly.',
      speed: 0.9,
      response_format: 'mp3',
    })
    expect(new Headers(upstream.mock.lastCall?.[1]?.headers).get('X-Test')).toBe('test-value')
    for (const [, init] of requests.mock.calls) {
      const headers = new Headers(init?.headers)
      expect(headers.get('Authorization')).toBe('Bearer test-key')
      expect(headers.get('HTTP-Referer')).toBe('https://airi.moeru.ai/')
      expect(headers.get('X-OpenRouter-Title')).toBe('Project AIRI')
    }
  })

  it.each([
    ['heygen/heygen-voice-1', 44100],
    ['heygen/heygen-voice-1-turbo', 44100],
    ['heygen/heygen-voice-1-turbo:free', 44100],
    ['google/gemini-3.1-flash-tts-preview', 24000],
    ['google/gemini-3.8-flash-tts', 24000],
    ['google/gemini-3.8-flash-lite-tts', 24000],
  ] as const)('wraps %s PCM with its documented rate of %i Hz', async (id, rate) => {
    const pcm = Uint8Array.from([0, 128, 255, 127, 0, 0, 1, 0])
    const upstream = vi.fn<typeof fetch>(async () => new Response(pcm, { headers: { 'Content-Type': 'audio/pcm' } }))
    mockCatalog(upstream, [model(id)])
    const audio = await synthesize(id)
    const header = new DataView(audio)

    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body)).response_format).toBe('pcm')
    expect(header.getUint32(24, true)).toBe(rate)
    expect(new Uint8Array(audio, 44)).toEqual(pcm)
  })

  it.each(['audio/wav', 'audio/pcm'])('passes an existing Gemini WAV through unchanged with %s', async (contentType) => {
    const wav = new Uint8Array(toWavFromPCM16(Uint8Array.from([1, 0, 2, 0]), 24000))
    mockCatalog(async () => new Response(wav, { headers: { 'Content-Type': contentType } }), [model('google/gemini-3.8-flash-tts')])
    const audio = await synthesize('google/gemini-3.8-flash-tts')
    expect(new Uint8Array(audio)).toEqual(wav)
  })

  it('rejects raw PCM when the model has no documented encoding contract', async () => {
    mockCatalog(async () => new Response(new Uint8Array([0, 0]), { headers: { 'Content-Type': 'audio/pcm' } }), [model('example/speech')])
    await expect(synthesize('example/speech')).rejects.toThrow('supported PCM encoding contract')
  })

  it.each([
    ['empty PCM', () => new Response(new Uint8Array(), { headers: { 'Content-Type': 'audio/pcm' } }), 'contains no audio'],
    ['odd PCM', () => new Response(new Uint8Array([1, 0, 2]), { headers: { 'Content-Type': 'audio/pcm' } }), 'incomplete 16-bit sample'],
    ['missing body', () => new Response(null), 'has no body'],
    ['body error', () => new Response('{"error":"Invalid voice"}', { headers: { 'Content-Type': 'application/json' } }), 'Invalid voice'],
    ['malformed WAV', () => new Response('not a wav file', { headers: { 'Content-Type': 'audio/wav' } }), 'supported PCM encoding contract'],
    ['HTTP error', () => new Response('Invalid voice', { status: 400 }), '400 Invalid voice'],
  ] as const)('rejects %s instead of returning unplayable audio', async (_name, response, error) => {
    mockCatalog(async () => response())
    await expect(synthesize('heygen/heygen-voice-1-turbo')).rejects.toThrow(error)
  })

  it('surfaces a body read failure', async () => {
    mockCatalog(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('Body read failed')) },
    }), { headers: { 'Content-Type': 'audio/pcm' } }))
    await expect(synthesize('heygen/heygen-voice-1-turbo')).rejects.toThrow('Body read failed')
  })

  it('collects independently padded chat-audio chunks through generateSpeech', async () => {
    const pcm = [Uint8Array.from([1, 0]), Uint8Array.from([2, 0])]
    const upstream = vi.fn<typeof fetch>(async () => chatResponse(pcm))
    mockCatalog(upstream)
    const audio = await synthesize('openai/gpt-audio-mini', { voice: 'alloy' }, 'audio/wav')

    expect(String(upstream.mock.lastCall?.[0])).toBe(`${config.baseUrl}chat/completions`)
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body))).toMatchObject({
      model: 'openai/gpt-audio-mini',
      modalities: ['text', 'audio'],
      audio: { voice: 'alloy', format: 'pcm16' },
      stream: true,
    })
    expect(new TextDecoder().decode(audio.slice(0, 4))).toBe('RIFF')
    expect(new DataView(audio).getUint32(24, true)).toBe(24000)
    expect(new Uint8Array(audio, 44)).toEqual(Uint8Array.from([1, 0, 2, 0]))
  })

  it.each([
    ['upstream error', 'data: {"error":{"message":"Stream failed"}}\n\n', 'Stream failed'],
    ['empty stream', 'data: [DONE]\n\n', 'contains no audio'],
    ['malformed event', 'data: invalid-json\n\n', 'JSON'],
    ['invalid base64', 'data: {"choices":[{"delta":{"audio":{"data":"!"}}}]}\n\n', 'Invalid character'],
  ])('surfaces a chat %s', async (_name, body, error) => {
    mockCatalog(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    await expect(synthesize('openai/gpt-audio-mini', { voice: 'alloy' })).rejects.toThrow(error)
  })
})

describe('openRouter cancellation and catalog ownership', () => {
  it('rejects a pre-aborted generateSpeech call without a network request', async () => {
    const requests = mockCatalog(vi.fn())
    const controller = new AbortController()
    controller.abort()
    await expect(synthesize('heygen/heygen-voice-1-turbo', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(requests).not.toHaveBeenCalled()
  })

  it.each([
    { id: 'minimax/speech-2.8-hd', contentType: 'audio/mpeg', phase: 'fetch' },
    { id: 'minimax/speech-2.8-hd', contentType: 'audio/mpeg', phase: 'body read' },
    { id: 'openai/gpt-audio-mini', contentType: 'text/event-stream', phase: 'body read' },
  ])('forwards cancellation during $phase for $id', async ({ id, contentType, phase }) => {
    const controller = new AbortController()
    const upstream = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal).toBe(controller.signal)
      if (phase === 'fetch') {
        controller.abort()
        throw controller.signal.reason
      }

      return new Response(new ReadableStream({
        pull(stream) {
          controller.abort()
          stream.error(init?.signal?.reason)
        },
      }, { highWaterMark: 0 }), { headers: { 'Content-Type': contentType } })
    })
    const requests = mockCatalog(upstream)
    await expect(synthesize(id, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(upstream).toHaveBeenCalledOnce()
    expect(requests.mock.calls.every(([, init]) => init?.signal === controller.signal)).toBe(true)
  })

  it('discards aborted voice discovery and retries on the same instance', async () => {
    const controller = new AbortController()
    const requests = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal).toBe(controller.signal)
      controller.abort()
      return jsonResponse([{ ...model('heygen/heygen-voice-1-turbo'), supported_voices: ['stale-voice'] }])
    })
    vi.stubGlobal('fetch', requests)
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    await expect(listVoices(config, provider, 'heygen/heygen-voice-1-turbo', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })

    requests.mockImplementation(async () => jsonResponse([{ ...model('heygen/heygen-voice-1-turbo'), supported_voices: ['fresh-voice'] }]))
    expect((await listVoices(config, provider, 'heygen/heygen-voice-1-turbo')).map(voice => voice.id)).toEqual(['fresh-voice'])
    expect(requests).toHaveBeenCalledTimes(2)
  })

  it('reuses discovery for speech segments and refreshes an explicit model-list request', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    const requests = mockCatalog(upstream)
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const speechModel = getSpeechModel(provider, 'minimax/speech-2.8-hd')
    const options = { input: 'Hello.', voice: 'test-voice' }
    await generateSpeech(speechModel, options)
    await generateSpeech(speechModel, options)
    expect(requests).toHaveBeenCalledTimes(3)
    await listModels(config, provider)
    expect(requests).toHaveBeenCalledTimes(4)
  })

  it('isolates catalogs by provider instance, API root, and key', async () => {
    const requests = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('Authorization')
      const voice = url.origin === 'https://other.example.com' ? 'other-voice' : auth === 'Bearer other-test-key' ? 'new-key-voice' : 'original-voice'
      return jsonResponse([{ ...model('example/speech'), supported_voices: [voice] }])
    })
    vi.stubGlobal('fetch', requests)
    const otherRoot = { ...config, baseUrl: 'https://other.example.com/v1' }
    const otherKey = { ...config, apiKey: 'other-test-key' }
    const original = await providerOpenRouterAudioSpeech.createProvider(config)
    const changedRoot = await providerOpenRouterAudioSpeech.createProvider(otherRoot)
    const changedKey = await providerOpenRouterAudioSpeech.createProvider(otherKey)
    expect((await listVoices(config, original, 'example/speech'))[0]?.id).toBe('original-voice')
    expect((await listVoices(otherRoot, changedRoot, 'example/speech'))[0]?.id).toBe('other-voice')
    expect((await listVoices(otherKey, changedKey, 'example/speech'))[0]?.id).toBe('new-key-voice')
    expect((await listVoices(config, original, 'example/speech'))[0]?.id).toBe('original-voice')
    expect(requests).toHaveBeenCalledTimes(3)
    expect(providerOpenRouterAudioSpeech.extraMethods!.voiceCatalogConfig!(config)).not.toEqual(
      providerOpenRouterAudioSpeech.extraMethods!.voiceCatalogConfig!(otherRoot),
    )
    expect(providerOpenRouterAudioSpeech.extraMethods!.voiceCatalogConfig!(config)).not.toEqual(
      providerOpenRouterAudioSpeech.extraMethods!.voiceCatalogConfig!(otherKey),
    )
  })

  it('surfaces discovery errors and does not cache them as an empty catalog', async () => {
    const requests = vi.fn<typeof fetch>(async () => new Response('Catalog unavailable', { status: 503 }))
    vi.stubGlobal('fetch', requests)
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    await expect(listModels(config, provider)).rejects.toThrow('503 Catalog unavailable')
    requests.mockImplementation(async () => jsonResponse([model('example/speech')]))
    expect((await listModels(config, provider)).map(entry => entry.id)).toEqual(['example/speech'])
  })
})

describe('openRouter review regressions for Issue #3456', () => {
  // https://github.com/moeru-ai/airi/issues/3456
  // ROOT CAUSE:
  // Temporary dropdown instances cannot refresh the cached synthesis instance. A model miss now refreshes that instance before routing.
  it('refreshes a cached synthesis instance after a temporary discovery instance finds a new model', async () => {
    let entries = [model('minimax/speech-2.8-hd')]
    const upstream = vi.fn<typeof fetch>(async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => new URL(String(input)).pathname.endsWith('/models')
      ? jsonResponse(entries)
      : upstream(input, init)))
    const cached = await providerOpenRouterAudioSpeech.createProvider(config)
    await generateSpeech(getSpeechModel(cached, entries[0]!.id), { input: 'Hello.', voice: 'test-voice' })
    entries = [...entries, model('fish-audio/s2.1-pro-free:free')]
    const temporary = await providerOpenRouterAudioSpeech.createProvider(config)
    expect((await listModels(config, temporary)).map(entry => entry.id)).toContain('fish-audio/s2.1-pro-free:free')

    const result = await (await generateSpeech(getSpeechModel(cached, 'fish-audio/s2.1-pro-free:free'), { input: 'Hello.', voice: 'custom-voice' })).arrayBuffer()
    expect(new TextDecoder().decode(result)).toBe('audio')
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body)).model).toBe('fish-audio/s2.1-pro-free:free')
  })

  it.each([
    ['HTTP error', () => new Response('Catalog unavailable', { status: 503 }), '503 Catalog unavailable'],
    ['network error', () => { throw new Error('Network unavailable') }, 'Network unavailable'],
    ['invalid JSON', () => new Response('invalid-json'), 'JSON'],
    ['invalid schema', () => jsonResponse([
      { ...model('minimax/speech-2.8-hd'), supported_voices: ['new-voice'] },
      { ...model('openai/gpt-audio-mini', 'Chat', 'audio'), architecture: { output_modalities: 'audio' } },
    ]), 'Invalid type'],
  ] as const)('retains known voices and routes after a refresh fails with %s', async (_name, response, error) => {
    const upstream = vi.fn<typeof fetch>(async input => new URL(String(input)).pathname.endsWith('/chat/completions')
      ? chatResponse()
      : new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    const entries = [
      { ...model('minimax/speech-2.8-hd'), supported_voices: ['speech-voice'] },
      { ...model('openai/gpt-audio-mini', 'Chat', 'audio'), supported_voices: ['chat-voice'] },
    ]
    const requests = mockCatalog(upstream, entries)
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    await listModels(config, provider)

    requests.mockImplementationOnce(async () => response())
    await expect(listModels(config, provider)).rejects.toThrow(error)
    expect((await listVoices(config, provider, 'minimax/speech-2.8-hd')).map(voice => voice.id)).toEqual(['speech-voice'])
    expect((await listVoices(config, provider, 'openai/gpt-audio-mini')).map(voice => voice.id)).toEqual(['chat-voice'])
    await generateSpeech(getSpeechModel(provider, 'minimax/speech-2.8-hd'), { input: 'Hello.', voice: 'speech-voice' })
    await generateSpeech(getSpeechModel(provider, 'openai/gpt-audio-mini'), { input: 'Hello.', voice: 'chat-voice' })
    expect(upstream.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/v1/audio/speech', '/v1/chat/completions'])
    expect(requests).toHaveBeenCalledTimes(4)
  })

  it('replaces models, voices, and routes after a successful refresh', async () => {
    let entries = [
      { ...model('minimax/speech-2.8-hd'), supported_voices: ['speech-voice'] },
      { ...model('openai/gpt-audio-mini', 'Chat entry', 'audio'), supported_voices: ['chat-voice'] },
    ]
    const upstream = vi.fn<typeof fetch>(async input => new URL(String(input)).pathname.endsWith('/chat/completions')
      ? chatResponse()
      : new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => new URL(String(input)).pathname.endsWith('/models')
      ? jsonResponse(entries)
      : upstream(input, init)))
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    await listModels(config, provider)
    await generateSpeech(getSpeechModel(provider, 'openai/gpt-audio-mini'), { input: 'Hello.', voice: 'chat-voice' })

    entries = [
      { ...model('openai/gpt-audio-mini', 'Speech entry'), supported_voices: [] },
      { ...model('example/new-speech'), supported_voices: ['new-voice'] },
    ]
    const models = await listModels(config, provider)
    expect(models.map(entry => entry.id)).toEqual(['openai/gpt-audio-mini', 'example/new-speech'])
    expect(models[0]?.name).toBe('Speech entry')
    expect(await listVoices(config, provider, 'openai/gpt-audio-mini')).toEqual([])
    expect((await listVoices(config, provider, 'example/new-speech')).map(voice => voice.id)).toEqual(['new-voice'])
    await generateSpeech(getSpeechModel(provider, 'openai/gpt-audio-mini'), { input: 'Hello.', voice: 'custom-voice' })
    expect(upstream.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/v1/chat/completions', '/v1/audio/speech'])
    await expect(listVoices(config, provider, 'minimax/speech-2.8-hd')).rejects.toThrow('does not advertise')
  })

  it('replaces a previous catalog with an empty successful response', async () => {
    const requests = mockCatalog(vi.fn(), [model('example/speech')])
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    await listModels(config, provider)

    requests.mockImplementation(async () => jsonResponse([]))
    expect(await listModels(config, provider)).toEqual([])
    await expect(listVoices(config, provider, 'example/speech')).rejects.toThrow('does not advertise')
    expect(requests).toHaveBeenCalledTimes(3)
  })

  it('cancels a successful model-miss response without replacing the synthesis catalog', async () => {
    mockCatalog(async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    const provider = await providerOpenRouterAudioSpeech.createProvider(config)
    const speechModel = getSpeechModel(provider, 'minimax/speech-2.8-hd')
    const options = { input: 'Hello.', voice: 'test-voice' }
    await generateSpeech(speechModel, options)
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal).toBe(controller.signal)
      controller.abort()
      return jsonResponse([model('example/new-model')])
    }))
    await expect(generateSpeech(getSpeechModel(provider, 'example/new-model'), {
      input: 'Hello.',
      voice: 'test-voice',
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
    const upstream = vi.fn<typeof fetch>(async () => new Response('audio', { headers: { 'Content-Type': 'audio/mpeg' } }))
    vi.stubGlobal('fetch', upstream)
    await generateSpeech(speechModel, options)
    expect(upstream).toHaveBeenCalledOnce()
    expect(String(upstream.mock.lastCall?.[0])).toBe(`${config.baseUrl}audio/speech`)
  })

  // https://github.com/moeru-ai/airi/issues/3456
  // ROOT CAUSE:
  // Dedicated format validation also rejected chat callers. The adapter now applies that validation only after endpoint selection.
  it('accepts the xsai WAV option for chat-audio through generateSpeech', async () => {
    const upstream = vi.fn<typeof fetch>(async () => chatResponse())
    mockCatalog(upstream)
    const audio = await synthesize('openai/gpt-audio-mini', { providerOptions: { speech: { outputFormat: 'wav' } } })
    expect(new TextDecoder().decode(audio.slice(0, 4))).toBe('RIFF')
    expect(new Uint8Array(audio, 44)).toEqual(Uint8Array.from([1, 0, 2, 0]))
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body)).audio.format).toBe('pcm16')
  })

  it('keeps format validation specific to dedicated speech', async () => {
    const upstream = vi.fn<typeof fetch>()
    mockCatalog(upstream)
    await expect(synthesize('minimax/speech-2.8-hd', { providerOptions: { speech: { outputFormat: 'wav' } } })).rejects.toThrow()
    expect(upstream).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/3456
  // ROOT CAUSE:
  // EOF was treated as successful completion. The collector now requires the Chat Completions terminal marker.
  it('rejects chat audio that ends before the protocol completion marker', async () => {
    const complete = await chatResponse().text()
    mockCatalog(async () => new Response(complete.replace('data: [DONE]\n\n', ''), { headers: { 'Content-Type': 'text/event-stream' } }))
    await expect(synthesize('openai/gpt-audio-mini')).rejects.toThrow('before [DONE]')
  })
})
