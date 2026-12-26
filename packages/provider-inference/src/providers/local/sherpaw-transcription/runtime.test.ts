import type { PushAudioInvokeRequest } from '@sherpaw/xsai-transcription'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { paraformerBilingualZhEn } from './models'
import { createProvider } from './runtime'

type FakeEvent = { type: 'transcription.started' } | { type: 'transcription.partial', index: number, text: string } | { type: 'transcription.completed' }

interface FakeTransport {
  pushes: PushAudioInvokeRequest[]
  failNextPush: boolean
  failLoad: boolean
  loads: number
  resets: number
  finishes: number
  terminated: boolean
}

const transports: FakeTransport[] = []
let nextLoadFails = false

vi.mock('@sherpaw/asr', () => ({ OnlineRecognizerTypes: { Paraformer: 'paraformer', Transducer: 'transducer' } }))

vi.mock('@sherpaw/xsai-transcription', async (importOriginal) => {
  const original = await importOriginal<typeof import('@sherpaw/xsai-transcription')>()
  return {
    ...original,
    createSherpawProvider: () => ({
      speech: () => {
        const state: FakeTransport = { pushes: [], failNextPush: false, failLoad: nextLoadFails, loads: 0, resets: 0, finishes: 0, terminated: false }
        nextLoadFails = false
        transports.push(state)
        let controller!: ReadableStreamDefaultController<FakeEvent>
        let spoken = 0
        return {
          events: new ReadableStream<FakeEvent>({
            start(value) {
              controller = value
            },
          }),
          inputSampleRate: 16000,
          load: async () => {
            state.loads += 1
            if (state.failLoad)
              throw new Error('model download failed')
          },
          push: async (payload: PushAudioInvokeRequest) => {
            state.pushes.push(payload)
            if (state.failNextPush) {
              state.failNextPush = false
              throw new Error('recognizer crashed')
            }
            // Sound gives a word. The tail silence gives no new text.
            if (payload.samples.some(sample => sample !== 0)) {
              spoken += 1
              controller.enqueue({ type: 'transcription.partial', index: 1, text: `word ${transports.length}.${spoken}` })
            }
            return { text: '', isEndpoint: false }
          },
          finish: async () => {
            state.finishes += 1
            return { text: '', sentenceCount: 0 }
          },
          reset: async () => {
            state.resets += 1
            spoken = 0
          },
          dispose: async () => {},
          loadSpeech: async () => {},
          terminateSpeech: () => {
            state.terminated = true
          },
        }
      },
    }),
  }
})

const host = {
  models: [{
    model: paraformerBilingualZhEn,
    files: {
      data: 'https://example.test/preload.data',
      metadata: 'https://example.test/preload.js.metadata',
      source: 'remote' as const,
    },
  }],
  workerURL: '/worker.js',
  fetchModel: fetch,
  getInterfaceLanguage: () => 'en',
  isMobile: () => true,
}

function speech() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value
    },
  })
  return {
    stream,
    say: () => controller.enqueue(new Uint8Array([0, 16, 0, 16])),
    end: () => controller.close(),
  }
}

function start(provider: ReturnType<typeof createProvider>, input: ReadableStream<Uint8Array>, abortSignal?: AbortSignal) {
  return provider.transcription('paraformer-zh-en', { abortSignal }).startSherpaw({ inputAudioStream: input, abortSignal })
}

describe('sherpaw transcription runtime', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { baseURI: 'https://example.test/' })
  })

  afterEach(() => {
    transports.length = 0
    nextLoadFails = false
    vi.unstubAllGlobals()
  })

  it('keeps one recognizer loaded between the inputs of one Provider instance, and ends it on disposal', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)

    const first = speech()
    const firstResult = start(provider, first.stream)
    first.say()
    first.end()
    expect(await firstResult.text).toBe('word 1.1')

    const second = speech()
    const secondResult = start(provider, second.stream)
    second.say()
    second.say()
    second.end()
    expect(await secondResult.text).toBe('word 1.2')

    expect(transports).toHaveLength(1)
    const [transport] = transports
    // The recognizer stream stays open: each input ends with tail silence and a reset, not with `finish`.
    expect(transport.finishes).toBe(0)
    expect(transport.pushes.filter(push => push.samples.every(sample => sample === 0))).toHaveLength(2)
    expect(transport.resets).toBeGreaterThanOrEqual(2)
    expect(transport.terminated).toBe(false)

    provider.dispose()
    expect(transport.terminated).toBe(true)
  })

  it('keeps a second recognizer for an overlapping input, and ends a third one after its input', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)

    const inputs = [speech(), speech(), speech()]
    const results = inputs.map(input => start(provider, input.stream))
    for (const input of inputs) {
      input.say()
      input.end()
    }
    expect(await Promise.all(results.map(result => result.text))).toEqual(['word 3.1', 'word 3.1', 'word 3.1'])
    expect(transports.map(transport => transport.terminated)).toEqual([false, false, true])

    // Both kept recognizers serve later inputs without a new Worker.
    const later = [speech(), speech()]
    const laterResults = later.map(input => start(provider, input.stream))
    for (const input of later) {
      input.say()
      input.end()
    }
    await Promise.all(laterResults.map(result => result.text))
    expect(transports).toHaveLength(3)
  })

  it('preloads one recognizer that the first input uses', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)
    await provider.preload()
    await provider.preload()
    expect(transports).toHaveLength(1)
    expect(transports[0].loads).toBe(1)

    const input = speech()
    const result = start(provider, input.stream)
    input.say()
    input.end()
    expect(await result.text).toBe('word 1.1')
    expect(transports).toHaveLength(1)
  })

  it('ends a recognizer whose preload failed, and loads a new one for the next input', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)
    nextLoadFails = true
    await expect(provider.preload()).rejects.toThrow('model download failed')
    expect(transports[0].terminated).toBe(true)

    const input = speech()
    const result = start(provider, input.stream)
    input.say()
    input.end()
    expect(await result.text).toBe('word 2.1')
  })

  it('ends a recognizer that failed, and loads a new one for the next input', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)

    const first = speech()
    const firstResult = start(provider, first.stream)
    transports[0].failNextPush = true
    first.say()
    first.end()
    await expect(firstResult.text).rejects.toThrow('recognizer crashed')
    expect(transports[0].terminated).toBe(true)

    const second = speech()
    const secondResult = start(provider, second.stream)
    second.say()
    second.end()
    expect(await secondResult.text).toBe('word 2.1')
  })

  it('keeps the recognizer when the capture ends with an error', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)

    let controller!: ReadableStreamDefaultController<Uint8Array>
    const broken = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value
      },
    })
    const firstResult = start(provider, broken)
    controller.enqueue(new Uint8Array([0, 16]))
    controller.error(new Error('capture lost'))
    await expect(firstResult.text).rejects.toThrow('capture lost')

    const second = speech()
    const secondResult = start(provider, second.stream)
    second.say()
    second.end()
    expect(await secondResult.text).toBe('word 1.1')
    expect(transports).toHaveLength(1)
    expect(transports[0].terminated).toBe(false)
  })

  it('keeps the recognizer after its reader cancels the snapshot stream', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)

    const first = speech()
    const firstResult = start(provider, first.stream)
    await firstResult.fullStream.cancel()
    first.say()
    first.end()
    await firstResult.text

    const second = speech()
    const secondResult = start(provider, second.stream)
    second.say()
    second.end()
    expect(await secondResult.text).toBe('word 1.1')
    expect(transports).toHaveLength(1)
    expect(transports[0].terminated).toBe(false)
  })

  it('keeps the recognizer after an aborted input and resets it', async () => {
    const provider = createProvider({ model: 'paraformer-zh-en' }, host)

    const abort = new AbortController()
    const first = speech()
    const firstResult = start(provider, first.stream, abort.signal)
    first.say()
    abort.abort(new Error('cancelled'))
    await expect(firstResult.text).rejects.toThrow('cancelled')

    const second = speech()
    const secondResult = start(provider, second.stream)
    second.say()
    second.end()
    expect(await secondResult.text).toBe('word 1.1')
    expect(transports).toHaveLength(1)
  })
})
