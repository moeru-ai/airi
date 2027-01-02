import type { LiveCallbacks, LiveConnectParameters, LiveServerMessage } from '@google/genai'

import type { GeminiTranscriptionProvider } from './index'

import { decodeBase64 } from '@moeru/std/base64'
import { toWavFromPCM16 } from '@proj-airi/audio/encoding'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerGoogleGeminiTranscription } from './index'

interface FakeSession {
  sendRealtimeInput: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

const live = vi.hoisted(() => ({
  clientOptions: [] as unknown[],
  connect: vi.fn<(params: LiveConnectParameters) => Promise<FakeSession>>(),
}))

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>()
  return {
    ...actual,
    GoogleGenAI: class {
      live = { connect: live.connect }
      constructor(options: unknown) {
        live.clientOptions.push(options)
      }
    },
  }
})

/** 100 ms of 16 kHz mono PCM16. */
const CHUNK_BYTES = 3200

function pcm(byteLength: number, fill = 1) {
  return new Uint8Array(byteLength).fill(fill)
}

function streamOf(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach(chunk => controller.enqueue(chunk))
      controller.close()
    },
  })
}

function serverMessage(serverContent: LiveServerMessage['serverContent']): LiveServerMessage {
  return { serverContent } as LiveServerMessage
}

/**
 * Connects a fake Live session. `onAudioEnd` runs when the provider sends `audioStreamEnd`,
 * so a test can answer with the messages that the server sends at that point.
 */
function fakeLiveSession(options: {
  onConnect?: (callbacks: LiveCallbacks) => void
  onAudioEnd?: (callbacks: LiveCallbacks) => void
} = {}) {
  const session: FakeSession = {
    sendRealtimeInput: vi.fn(),
    close: vi.fn(),
  }
  live.connect.mockImplementation(async (params) => {
    const callbacks = params.callbacks!
    session.sendRealtimeInput.mockImplementation((input: { audioStreamEnd?: boolean }) => {
      if (input.audioStreamEnd)
        queueMicrotask(() => options.onAudioEnd?.(callbacks))
    })
    options.onConnect?.(callbacks)
    return session as never
  })
  return session
}

async function createProvider(apiKey: string) {
  return await providerGoogleGeminiTranscription.createProvider({ apiKey }) as unknown as GeminiTranscriptionProvider
}

/** Starts a transcription. The caller advances the fake timers until the session ends. */
async function startTranscription(body: BodyInit) {
  const provider = await createProvider('test-key')
  const request = provider.transcription('gemini-transcribe-live-1')
  const response = await request.fetch!(new URL('https://example.com'), { method: 'POST', body })
  return response.text()
}

/** Runs a transcription past every wait for more transcripts and returns its SSE events. */
async function transcribe(body: BodyInit) {
  const result = startTranscription(body)
  // Attach the handler now. A rejection can happen while the timers advance.
  result.catch(() => {})
  await vi.advanceTimersByTimeAsync(5000)
  const text = await result
  return text
    .split('\n\n')
    .filter(Boolean)
    .map(line => JSON.parse(line.slice('data: '.length)) as { type: string, text?: string, isFinal?: boolean })
}

function sentAudio(session: FakeSession) {
  return session.sendRealtimeInput.mock.calls
    .map(([input]) => input as { audio?: { data: string, mimeType: string } })
    .filter(input => input.audio)
    .map(input => input.audio!)
}

describe('providerGoogleGeminiTranscription', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    live.clientOptions.length = 0
    live.connect.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('declares streaming input and output over WebSocket', () => {
    expect(providerGoogleGeminiTranscription.capabilities?.transcription).toEqual({
      protocol: 'websocket',
      generateOutput: false,
      streamOutput: true,
      streamInput: true,
    })
  })

  it('opens a Live session with input transcription and text output', async () => {
    fakeLiveSession({
      onAudioEnd: callbacks => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'hello' } })),
    })

    await transcribe(streamOf(pcm(CHUNK_BYTES)))

    const params = live.connect.mock.calls[0]![0]
    expect(params.model).toBe('gemini-transcribe-live-1')
    expect(params.config?.responseModalities).toEqual(['TEXT'])
    expect(params.config?.inputAudioTranscription).toEqual({})
    expect(live.clientOptions[0]).toMatchObject({ apiKey: 'test-key', httpOptions: { apiVersion: 'v1beta' } })
  })

  it('sends PCM in 100 ms chunks, then ends the audio stream', async () => {
    const session = fakeLiveSession({
      onAudioEnd: callbacks => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'hello' } })),
    })

    // 1.5 chunks in two pieces that do not line up with chunk borders, plus one odd byte.
    await transcribe(streamOf(pcm(1000), pcm(CHUNK_BYTES + 601)))

    const audio = sentAudio(session)
    expect(audio.map(chunk => decodeBase64(chunk.data).byteLength)).toEqual([CHUNK_BYTES, 1600])
    expect(audio[0]!.mimeType).toBe('audio/pcm;rate=16000')
    expect(session.sendRealtimeInput.mock.calls.at(-1)![0]).toEqual({ audioStreamEnd: true })
    expect(session.close).toHaveBeenCalledOnce()
  })

  it('removes the WAV header of a recorded file', async () => {
    const session = fakeLiveSession({
      onAudioEnd: callbacks => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'hello' } })),
    })
    const samples = pcm(CHUNK_BYTES, 7)
    const wav = new Uint8Array(toWavFromPCM16(samples, 16000))

    // Split inside the header, so the provider must wait for the whole header.
    await transcribe(streamOf(wav.subarray(0, 20), wav.subarray(20)))

    const audio = sentAudio(session)
    expect(audio).toHaveLength(1)
    expect(decodeBase64(audio[0]!.data)).toEqual(samples)
  })

  it('accepts the whole recording as one buffer', async () => {
    const session = fakeLiveSession({
      onAudioEnd: callbacks => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'hello' } })),
    })

    await transcribe(pcm(CHUNK_BYTES * 2))

    expect(sentAudio(session)).toHaveLength(2)
  })

  it('emits interim text, then appends each final segment', async () => {
    fakeLiveSession({
      onConnect: (callbacks) => {
        callbacks.onmessage(serverMessage({ interimInputTranscription: { text: 'good mor' } }))
        callbacks.onmessage(serverMessage({ inputTranscription: { text: 'Good morning.' } }))
        callbacks.onmessage(serverMessage({ interimInputTranscription: { text: 'how are' } }))
      },
      onAudioEnd: callbacks => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'How are you?' } })),
    })

    const events = await transcribe(streamOf(pcm(CHUNK_BYTES)))

    expect(events).toEqual([
      expect.objectContaining({ type: 'transcript.text.snapshot', text: 'good mor', isFinal: false }),
      expect.objectContaining({ type: 'transcript.text.snapshot', text: 'Good morning.', isFinal: true }),
      expect.objectContaining({ type: 'transcript.text.snapshot', text: 'Good morning.\nhow are', isFinal: false }),
      expect.objectContaining({ type: 'transcript.text.snapshot', text: 'Good morning.\nHow are you?', isFinal: true }),
      { type: 'transcript.text.done', delta: '' },
    ])
  })

  it('keeps every final segment that arrives after the end of the audio', async () => {
    fakeLiveSession({
      onAudioEnd: (callbacks) => {
        callbacks.onmessage(serverMessage({ inputTranscription: { text: 'First sentence.' } }))
        setTimeout(() => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'Second sentence.' } })), 500)
      },
    })

    const events = await transcribe(streamOf(pcm(CHUNK_BYTES)))

    expect(events.at(-2)).toEqual(expect.objectContaining({ text: 'First sentence.\nSecond sentence.', isFinal: true }))
  })

  it('ends one second after a final segment when no more text follows', async () => {
    fakeLiveSession({
      onAudioEnd: callbacks => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'hello' } })),
    })
    let ended = false

    const result = startTranscription(streamOf(pcm(CHUNK_BYTES))).then(() => {
      ended = true
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(ended).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await result

    expect(ended).toBe(true)
  })

  it('ends after a timeout when no transcript follows the end of the audio', async () => {
    const session = fakeLiveSession()

    const result = startTranscription(streamOf(pcm(CHUNK_BYTES)))
    await vi.advanceTimersByTimeAsync(3000)
    const events = (await result).split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice('data: '.length)) as unknown)

    expect(events).toEqual([{ type: 'transcript.text.done', delta: '' }])
    expect(session.close).toHaveBeenCalledOnce()
  })

  it('fails when the server closes the session before the audio ends', async () => {
    // A rejected API key closes the socket before `setupComplete`, so `connect` never resolves.
    live.connect.mockImplementation(async (params) => {
      queueMicrotask(() => params.callbacks!.onclose!({ code: 1007, reason: 'API key not valid' } as CloseEvent))
      return new Promise<never>(() => {})
    })

    await expect(transcribe(streamOf(pcm(CHUNK_BYTES)))).rejects.toThrow('Gemini Live transcription closed (1007): API key not valid')
  })

  it('fails when the server closes with an error code after the audio ends', async () => {
    fakeLiveSession({
      onAudioEnd: callbacks => callbacks.onclose!({ code: 1011, reason: 'Internal error' } as CloseEvent),
    })

    await expect(transcribe(streamOf(pcm(CHUNK_BYTES)))).rejects.toThrow('Gemini Live transcription closed (1011): Internal error')
  })

  it('ends normally when the server closes with code 1000 after the audio ends', async () => {
    fakeLiveSession({
      onAudioEnd: (callbacks) => {
        callbacks.onmessage(serverMessage({ inputTranscription: { text: 'hello' } }))
        callbacks.onclose!({ code: 1000, reason: '' } as CloseEvent)
      },
    })

    const events = await transcribe(streamOf(pcm(CHUNK_BYTES)))

    expect(events.at(-1)).toEqual({ type: 'transcript.text.done', delta: '' })
  })

  it('stops pumping audio and clears timers when the caller aborts mid-stream', async () => {
    let audioCancelled = false
    let pulls = 0
    const buffered = Promise.withResolvers<void>()
    const audio = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) {
          // Less than one 100 ms chunk so bytes stay buffered inside the chunker.
          controller.enqueue(pcm(1000))
          return
        }
        buffered.resolve()
      },
      cancel() {
        audioCancelled = true
      },
    }, { highWaterMark: 0 })
    const session = fakeLiveSession()
    const abortController = new AbortController()
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: audio,
      signal: abortController.signal,
    })
    const reading = response.text()
    reading.catch(() => {})

    await buffered.promise
    abortController.abort(new DOMException('Stopped by caller', 'AbortError'))

    await expect(reading).rejects.toThrow('Stopped by caller')
    expect(audioCancelled).toBe(true)
    expect(audio.locked).toBe(false)
    expect(session.sendRealtimeInput).not.toHaveBeenCalled()
    expect(session.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops pumping audio and clears timers when the server closes early mid-stream', async () => {
    let audioCancelled = false
    let pulls = 0
    let callbacks!: LiveCallbacks
    const buffered = Promise.withResolvers<void>()
    const audio = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) {
          controller.enqueue(pcm(1000))
          return
        }
        buffered.resolve()
      },
      cancel() {
        audioCancelled = true
      },
    }, { highWaterMark: 0 })
    const session = fakeLiveSession({
      onConnect: (connected) => {
        callbacks = connected
      },
    })
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: audio,
    })
    const reading = response.text()
    reading.catch(() => {})

    await buffered.promise
    callbacks.onclose!({ code: 1011, reason: 'Internal error' } as CloseEvent)

    await expect(reading).rejects.toThrow('Gemini Live transcription closed (1011): Internal error')
    expect(audioCancelled).toBe(true)
    expect(audio.locked).toBe(false)
    expect(session.sendRealtimeInput).not.toHaveBeenCalled()
    expect(session.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not flush when EOF races with a server error in the same turn', async () => {
    let pulls = 0
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    let callbacks!: LiveCallbacks
    const buffered = Promise.withResolvers<void>()
    const audio = new ReadableStream<Uint8Array>({
      pull(controller) {
        streamController = controller
        pulls += 1
        if (pulls === 1) {
          controller.enqueue(pcm(1000))
          return
        }
        buffered.resolve()
      },
    }, { highWaterMark: 0 })
    const session = fakeLiveSession({
      onConnect: (connected) => {
        callbacks = connected
      },
    })
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: audio,
    })
    const reading = response.text()
    reading.catch(() => {})

    await buffered.promise
    // Close audio and emit a server error in the same turn, before `finally` runs.
    streamController.close()
    callbacks.onerror!({ message: 'Socket lost' } as ErrorEvent)

    await expect(reading).rejects.toThrow('Gemini Live transcription failed: Socket lost')
    expect(session.sendRealtimeInput).not.toHaveBeenCalled()
    expect(session.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the armed final transcript timer when aborted after audioStreamEnd', async () => {
    const audioEndSent = Promise.withResolvers<void>()
    const session = fakeLiveSession({
      onAudioEnd: () => {
        audioEndSent.resolve()
      },
    })
    const abortController = new AbortController()
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: streamOf(pcm(CHUNK_BYTES)),
      signal: abortController.signal,
    })
    const reading = response.text()
    reading.catch(() => {})

    await audioEndSent.promise
    expect(vi.getTimerCount()).toBe(1)

    abortController.abort(new DOMException('Cancelled while waiting', 'AbortError'))

    await expect(reading).rejects.toThrow('Cancelled while waiting')
    expect(session.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores completion and late messages when the response stream cancels', async () => {
    let callbacks!: LiveCallbacks
    const audioEndSent = Promise.withResolvers<void>()
    const session = fakeLiveSession({
      onConnect: (connected) => {
        callbacks = connected
      },
      onAudioEnd: () => {
        audioEndSent.resolve()
      },
    })
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: streamOf(pcm(CHUNK_BYTES)),
    })
    const reader = response.body!.getReader()

    await audioEndSent.promise
    // Resolve `transcribeLive` and cancel the SSE stream before the completion microtask runs.
    callbacks.onmessage(serverMessage({ inputTranscription: { text: 'done' }, turnComplete: true }))
    await reader.cancel('Consumer stopped')
    await Promise.resolve()

    expect(() => callbacks.onmessage(serverMessage({ inputTranscription: { text: 'late' } }))).not.toThrow()
    expect(session.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('closes promptly without waiting when audio cancellation stays pending', async () => {
    const [branch, sibling] = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(pcm(1000))
      },
    }).tee()
    const connected = Promise.withResolvers<void>()
    const session = fakeLiveSession({
      onConnect: () => {
        connected.resolve()
      },
    })
    const abortController = new AbortController()
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: branch,
      signal: abortController.signal,
    })
    const reading = response.text()
    reading.catch(() => {})

    await connected.promise
    abortController.abort(new DOMException('Stopped', 'AbortError'))

    await expect(reading).rejects.toThrow('Stopped')
    expect(branch.locked).toBe(false)
    expect(session.sendRealtimeInput).not.toHaveBeenCalled()
    expect(session.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await sibling.cancel()
  })

  it('cancels the audio stream without connecting or blocking when the signal is already aborted', async () => {
    const [branch, sibling] = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(pcm(1000))
      },
    }).tee()
    const abortController = new AbortController()
    abortController.abort(new DOMException('Already stopped', 'AbortError'))
    const provider = await createProvider('test-key')
    const request = provider.transcription('gemini-transcribe-live-1')

    const response = await request.fetch(new URL('https://example.com'), {
      method: 'POST',
      body: branch,
      signal: abortController.signal,
    })

    await expect(response.text()).rejects.toThrow('Already stopped')
    expect(live.connect).not.toHaveBeenCalled()
    expect(branch.locked).toBe(false)
    await sibling.cancel()
  })

  it('keeps the options of each model when several are created', async () => {
    fakeLiveSession()
    const first = await createProvider('first-key')
    const second = await createProvider('second-key')
    const firstModel = first.transcription('first-model')
    const secondModel = second.transcription('second-model')

    const response = await firstModel.fetch(new URL('https://example.com'), { method: 'POST', body: streamOf(pcm(CHUNK_BYTES)) })
    await vi.advanceTimersByTimeAsync(5000)
    await response.text()

    expect(firstModel.model).toBe('first-model')
    expect(secondModel.model).toBe('second-model')
    expect(live.clientOptions).toEqual([expect.objectContaining({ apiKey: 'first-key' })])
    expect(live.connect).toHaveBeenCalledWith(expect.objectContaining({ model: 'first-model' }))
  })

  it('requires an API key', async () => {
    await expect(async () => providerGoogleGeminiTranscription.createProvider({ apiKey: ' ' })).rejects.toThrow('Google Gemini API key is required.')
  })

  it('lists the Gemini Transcribe Live model', async () => {
    const config = { apiKey: 'test-key' }
    const provider = await providerGoogleGeminiTranscription.createProvider(config)
    const models = await providerGoogleGeminiTranscription.extraMethods!.listModels!(config, provider)

    expect(models.map(model => model.id)).toEqual(['gemini-transcribe-live-1'])
  })
})
