import type { SpeechProvider } from '../../../types'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerOpenAIAudioSpeech } from './index'
import { OPENAI_REALTIME_SPEECH_MODEL } from './realtime-speech'

interface ServerScript {
  (socket: MockRealtimeSocket): void
}

/** Stands in for the OpenAI Realtime WebSocket server. It records client events and replies with a script. */
class MockRealtimeSocket extends EventTarget {
  static instances: MockRealtimeSocket[] = []
  static script: ServerScript = () => {}

  readonly sent: Array<Record<string, unknown>> = []
  closed = false

  constructor(readonly url: string, readonly protocols: string[]) {
    super()
    MockRealtimeSocket.instances.push(this)
    queueMicrotask(() => this.dispatchEvent(new Event('open')))
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
    if (this.sent.length === 2)
      queueMicrotask(() => MockRealtimeSocket.script(this))
  }

  close() {
    this.closed = true
  }

  reply(event: Record<string, unknown>) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  }

  sendAudio(...chunks: number[][]) {
    for (const chunk of chunks)
      this.reply({ type: 'response.output_audio.delta', delta: btoa(String.fromCharCode(...chunk)) })
  }
}

async function createSpeechModel(model: string) {
  const provider = await providerOpenAIAudioSpeech.createProvider({
    apiKey: ' sk-test ',
    baseUrl: 'https://api.openai.com/v1/',
  }) as SpeechProvider
  return provider.speech(model)
}

describe('openai realtime speech', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', MockRealtimeSocket)
  })

  afterEach(() => {
    MockRealtimeSocket.instances = []
    MockRealtimeSocket.script = () => {}
    vi.unstubAllGlobals()
  })

  it('reads the text through an out-of-band Realtime response and returns WAV', async () => {
    MockRealtimeSocket.script = (socket) => {
      socket.sendAudio([1, 2, 3, 4], [5, 6])
      socket.reply({ type: 'response.done', response: { status: 'completed' } })
    }

    const speechModel = await createSpeechModel('tts-1')
    const response = await speechModel({
      input: 'The blue circle is on the left.',
      voice: 'marin',
      providerOptions: { speech: { speed: 2, instructions: 'Calm and warm.' } },
    })

    expect(response.headers.get('Content-Type')).toBe('audio/wav')
    const wav = new Uint8Array(await response.arrayBuffer())
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(24000)
    expect([...wav.subarray(44)]).toEqual([1, 2, 3, 4, 5, 6])

    const [socket] = MockRealtimeSocket.instances
    expect(socket!.url).toBe(`wss://api.openai.com/v1/realtime?model=${OPENAI_REALTIME_SPEECH_MODEL}`)
    expect(socket!.protocols).toEqual(['realtime', 'openai-insecure-api-key.sk-test'])
    expect(socket!.closed).toBe(true)

    const [sessionUpdate, responseCreate] = socket!.sent
    expect(sessionUpdate).toMatchObject({
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        // Realtime accepts 0.25 to 1.5, so a saved speed of 2 is clamped.
        audio: { output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin', speed: 1.5 } },
      },
    })
    expect((sessionUpdate!.session as { instructions: string }).instructions).toContain('Calm and warm.')
    expect(responseCreate).toEqual({
      type: 'response.create',
      response: {
        conversation: 'none',
        output_modalities: ['audio'],
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'The blue circle is on the left.' }] }],
      },
    })
  })

  // ROOT CAUSE:
  // The promise executor returns before WebSocket events arrive. Each listener must report errors to the request.
  // Otherwise a later event can turn a failed decode into a partial WAV or hide a send failure.
  it('rejects malformed audio even when the response completes with valid samples', async () => {
    MockRealtimeSocket.script = (socket) => {
      socket.sendAudio([1, 2])
      socket.reply({ type: 'response.output_audio.delta', delta: '%%%' })
      socket.reply({ type: 'response.done', response: { status: 'completed' } })
    }

    const speechModel = await createSpeechModel(OPENAI_REALTIME_SPEECH_MODEL)
    await expect(speechModel({ input: 'Hello', voice: 'marin' })).rejects.toMatchObject({ name: 'InvalidCharacterError' })
    expect(MockRealtimeSocket.instances[0]!.closed).toBe(true)
  })

  it('rejects a send failure before a later abort', async () => {
    const controller = new AbortController()
    const speechModel = await createSpeechModel(OPENAI_REALTIME_SPEECH_MODEL)
    const response = speechModel({ input: 'Hello', voice: 'marin', signal: controller.signal })
    const socket = MockRealtimeSocket.instances[0]!
    const error = new Error('Send failed')
    socket.send = () => {
      throw error
    }
    queueMicrotask(() => controller.abort())

    await expect(response).rejects.toBe(error)
    expect(socket.closed).toBe(true)
  })

  it('sends no text if the request is aborted before open', async () => {
    const controller = new AbortController()
    const speechModel = await createSpeechModel(OPENAI_REALTIME_SPEECH_MODEL)
    const response = speechModel({ input: 'Hello', voice: 'marin', signal: controller.signal })
    controller.abort()

    await expect(response).rejects.toMatchObject({ name: 'AbortError' })
    expect(MockRealtimeSocket.instances[0]!.sent).toEqual([])
  })

  it('rejects a Realtime error event with its details', async () => {
    MockRealtimeSocket.script = socket => socket.reply({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'invalid_value', message: 'Invalid voice.', param: 'session.audio.output.voice' },
    })

    const speechModel = await createSpeechModel(OPENAI_REALTIME_SPEECH_MODEL)
    await expect(speechModel({ input: 'Hello', voice: 'custom' }))
      .rejects
      .toThrow('invalid_request_error, invalid_value, param session.audio.output.voice: Invalid voice.')
  })

  it('rejects an incomplete response', async () => {
    MockRealtimeSocket.script = socket => socket.reply({
      type: 'response.done',
      response: { status: 'incomplete', status_details: { reason: 'content_filter' } },
    })

    const speechModel = await createSpeechModel(OPENAI_REALTIME_SPEECH_MODEL)
    await expect(speechModel({ input: 'Hello', voice: 'marin' })).rejects.toThrow('status incomplete: content_filter')
  })

  it('rejects a voice that Realtime does not have before connecting', async () => {
    const speechModel = await createSpeechModel('tts-1')
    expect(() => speechModel({ input: 'Hello', voice: 'fable' })).toThrow('OpenAI voice "fable" is no longer available')
    expect(MockRealtimeSocket.instances).toHaveLength(0)
  })

  it('closes the connection when the request is aborted', async () => {
    const controller = new AbortController()
    MockRealtimeSocket.script = () => controller.abort(new Error('stopped'))

    const speechModel = await createSpeechModel(OPENAI_REALTIME_SPEECH_MODEL)
    await expect(speechModel({ input: 'Hello', voice: 'marin', signal: controller.signal })).rejects.toThrow('stopped')
    expect(MockRealtimeSocket.instances[0]!.closed).toBe(true)
  })
})
