import type { SpeechModel, SpeechModelOptions } from '@xsai/audio'

import { toWavFromPCM16 } from '@proj-airi/audio/encoding'

/**
 * The model that OpenAI names as the replacement for every Speech API model it shuts down on 2027-01-06.
 *
 * See https://developers.openai.com/api/docs/deprecations
 */
export const OPENAI_REALTIME_SPEECH_MODEL = 'gpt-realtime-2.1-mini'

/** Speech API models that OpenAI shuts down on 2027-01-06. Saved selections of these use the Realtime replacement. */
export const SHUT_DOWN_SPEECH_MODELS: readonly string[] = [
  'tts-1',
  'tts-1-hd',
  'gpt-4o-mini-tts',
  'gpt-4o-mini-tts-2025-03-20',
  'gpt-4o-mini-tts-2025-12-15',
]

/**
 * Built-in Realtime voices.
 *
 * See https://developers.openai.com/api/docs/guides/realtime-conversations#voice-options
 */
export const OPENAI_REALTIME_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'] as const

/** Voices of tts-1 and tts-1-hd that Realtime does not have. */
const SPEECH_ONLY_VOICES: readonly string[] = ['fable', 'nova', 'onyx']

/**
 * Speed limits of `session.audio.output.speed`.
 *
 * See https://developers.openai.com/api/reference/resources/realtime/client-events#session.update
 */
export const OPENAI_REALTIME_SPEED_RANGE = { min: 0.25, max: 1.5 } as const

/** Realtime `audio/pcm` output is PCM16 mono and only supports 24 kHz. */
const REALTIME_SAMPLE_RATE = 24000

/**
 * The OpenAI text-to-speech guide uses this instruction for Realtime.
 * The model can still change words, which the guide also notes.
 *
 * See https://developers.openai.com/api/docs/guides/text-to-speech#generate-speech-with-realtime
 */
const READ_ALOUD_INSTRUCTIONS = 'Read the supplied text aloud exactly as written. Do not add, remove, or answer anything.'

/**
 * Returns the Realtime model for a saved model id. An empty id or a shut-down Speech API model uses the replacement.
 *
 * Supported policy: provider settings, speech module selections, and character cards store this id.
 * The README of this package documents why the resolver covers them instead of a stored-data migration.
 */
export function resolveOpenAIRealtimeSpeechModel(model: string | undefined) {
  if (!model || SHUT_DOWN_SPEECH_MODELS.includes(model))
    return OPENAI_REALTIME_SPEECH_MODEL
  return model
}

/** Converts the provider base URL, for example `https://api.openai.com/v1/`, to its Realtime WebSocket URL. */
export function toRealtimeUrl(baseUrl: string, model: string) {
  const url = new URL('realtime', baseUrl)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  url.searchParams.set('model', model)
  return url.toString()
}

export interface RealtimeSpeechModelOptions {
  apiKey: string
  baseUrl: string
  model: string
}

interface RealtimeErrorDetails {
  code?: string | null
  message?: string
  param?: string | null
  type?: string
}

interface RealtimeServerEvent {
  delta?: string
  error?: RealtimeErrorDetails
  response?: {
    status?: string
    status_details?: { error?: RealtimeErrorDetails, reason?: string } | null
  }
  type?: string
}

function describeRealtimeError(error: RealtimeErrorDetails | undefined) {
  if (!error)
    return 'unknown error'
  const labels = [error.type, error.code, error.param ? `param ${error.param}` : undefined].filter(Boolean)
  return labels.length ? `${labels.join(', ')}: ${error.message ?? ''}` : error.message ?? 'unknown error'
}

function decodeBase64(base64: string) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index)
  return bytes
}

function concatChunks(chunks: Uint8Array[]) {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function clampSpeed(speed: number | undefined) {
  if (speed === undefined)
    return undefined
  return Math.min(OPENAI_REALTIME_SPEED_RANGE.max, Math.max(OPENAI_REALTIME_SPEED_RANGE.min, speed))
}

function speechInstructions(style: string | undefined) {
  const trimmed = style?.trim()
  return trimmed ? `${READ_ALOUD_INSTRUCTIONS}\n\nVoice style: ${trimmed}` : READ_ALOUD_INSTRUCTIONS
}

/**
 * Creates a speech model that reads text through one out-of-band OpenAI Realtime response.
 *
 * Use when:
 * - The OpenAI speech provider must generate speech after the Speech API models shut down
 *
 * Expects:
 * - `baseUrl` is the OpenAI API base URL that ends in `/`
 *
 * Returns:
 * - A WAV response with 24 kHz PCM16 mono audio
 */
export function createOpenAIRealtimeSpeechModel(options: RealtimeSpeechModelOptions): SpeechModel {
  return (request: SpeechModelOptions) => {
    if (!request.input)
      throw new Error('Missing input text for OpenAI speech')
    if (request.voice && SPEECH_ONLY_VOICES.includes(request.voice))
      throw new Error(`OpenAI voice "${request.voice}" is no longer available. Choose one of: ${OPENAI_REALTIME_VOICES.join(', ')}.`)

    const signal = request.signal
    signal?.throwIfAborted()

    const speechOptions = request.providerOptions?.speech
    const url = toRealtimeUrl(options.baseUrl, options.model)
    // NOTICE:
    // A browser WebSocket cannot send an Authorization header.
    // The Realtime WebSocket guide authenticates browser clients with this subprotocol instead.
    // Source: https://developers.openai.com/api/docs/guides/realtime-websocket
    // Removal condition: AIRI mints short-lived Realtime client secrets for the user's key.
    const socket = new WebSocket(url, ['realtime', `openai-insecure-api-key.${options.apiKey}`])

    return new Promise<Response>((resolve, reject) => {
      const chunks: Uint8Array[] = []
      const listeners = new AbortController()

      function onAbort() {
        finish({ error: signal?.reason instanceof Error ? signal.reason : new DOMException('Speech cancelled', 'AbortError') })
      }

      function finish(result: { error: unknown } | { response: Response }) {
        if (listeners.signal.aborted)
          return
        // Detach all listeners before closing so that the first result wins.
        listeners.abort()
        if ('error' in result)
          reject(result.error)
        else
          resolve(result.response)

        try {
          socket.close()
        }
        catch {
          // A close failure cannot change the result of the request.
        }
      }

      function guard<T extends Event>(handle: (event: T) => void) {
        return (event: T) => {
          try {
            handle(event)
          }
          catch (error) {
            finish({ error })
          }
        }
      }

      function onOpen() {
        socket.send(JSON.stringify({
          type: 'session.update',
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            instructions: speechInstructions(speechOptions?.instructions),
            audio: {
              output: {
                format: { type: 'audio/pcm', rate: REALTIME_SAMPLE_RATE },
                ...(request.voice ? { voice: request.voice } : {}),
                ...(speechOptions?.speed !== undefined ? { speed: clampSpeed(speechOptions.speed) } : {}),
              },
            },
          },
        }))
        socket.send(JSON.stringify({
          type: 'response.create',
          response: {
            // An out-of-band response keeps the text out of the conversation, so the model reads it instead of replying.
            conversation: 'none',
            output_modalities: ['audio'],
            input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: request.input }] }],
          },
        }))
      }

      function onMessage(message: MessageEvent) {
        let event: RealtimeServerEvent
        try {
          event = JSON.parse(String(message.data)) as RealtimeServerEvent
        }
        catch (error) {
          finish({ error: new Error('OpenAI Realtime sent an event that is not JSON', { cause: error }) })
          return
        }

        if (event.type === 'error') {
          finish({ error: new Error(`OpenAI Realtime error: ${describeRealtimeError(event.error)}`) })
          return
        }
        if (event.type === 'response.output_audio.delta' && event.delta) {
          chunks.push(decodeBase64(event.delta))
          return
        }
        if (event.type !== 'response.done')
          return

        const status = event.response?.status
        if (status !== 'completed') {
          const details = event.response?.status_details
          const reason = [details?.reason, details?.error ? describeRealtimeError(details.error) : undefined].filter(Boolean).join(', ')
          finish({ error: new Error(`OpenAI Realtime response ended with status ${status ?? 'unknown'}${reason ? `: ${reason}` : ''}`) })
          return
        }

        const pcm = concatChunks(chunks)
        if (!pcm.byteLength || pcm.byteLength % 2 !== 0) {
          finish({ error: new Error('OpenAI Realtime returned no complete audio') })
          return
        }
        finish({ response: new Response(toWavFromPCM16(pcm, REALTIME_SAMPLE_RATE), { headers: { 'Content-Type': 'audio/wav' } }) })
      }

      const listenerOptions = { signal: listeners.signal }
      signal?.addEventListener('abort', onAbort, listenerOptions)
      socket.addEventListener('open', guard(onOpen), listenerOptions)
      socket.addEventListener('message', guard(onMessage), listenerOptions)
      socket.addEventListener('error', () => finish({ error: new Error('OpenAI Realtime connection failed. Check the API key and base URL.') }), listenerOptions)
      socket.addEventListener('close', (event: CloseEvent) => finish({ error: new Error(`OpenAI Realtime closed the connection before the audio was complete (code ${event.code}${event.reason ? `: ${event.reason}` : ''})`) }), listenerOptions)
    })
  }
}
