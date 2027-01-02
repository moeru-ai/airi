import type { StreamTranscriptionSnapshot, TranscriptionProvider } from '../../../types'

import { z } from 'zod'

import { defineProvider } from '../../registry'
import { transcribeLive } from './session'

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/'
const DEFAULT_MODEL = 'gemini-transcribe-live-1'

const googleGeminiTranscriptionConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default(DEFAULT_BASE_URL),
})

type GoogleGeminiTranscriptionConfig = z.input<typeof googleGeminiTranscriptionConfigSchema>

type AudioChunk = ArrayBuffer | ArrayBufferView

/**
 * The request options the Hearing stream adapter reads from `provider.transcription(model)`.
 *
 * `fetch` stands in for the HTTP call: it opens a Live session and answers with SSE.
 */
export interface GeminiTranscriptionRequestOptions {
  baseURL: string
  model: string
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface GeminiTranscriptionProvider {
  transcription: (model?: string) => GeminiTranscriptionRequestOptions
}

/**
 * Events of the SSE response that the Hearing stream adapter reads.
 * A snapshot replaces the transcript. `done` marks the end of the stream.
 */
type TranscriptionEvent
  = | StreamTranscriptionSnapshot
    | { delta: string, type: 'transcript.text.done' }

const sseEncoder = new TextEncoder()

/**
 * Reads the audio of a streaming request body.
 *
 * Browsers that cannot upload a stream body send the whole recording as one buffer.
 */
function audioStreamOf(body: RequestInit['body']): ReadableStream<AudioChunk> {
  if (body instanceof ReadableStream)
    return body as ReadableStream<AudioChunk>
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return new ReadableStream<AudioChunk>({
      start(controller) {
        controller.enqueue(body)
        controller.close()
      },
    })
  }
  throw new TypeError('Gemini Live transcription needs the audio as a stream or a buffer.')
}

function streamOnly(): never {
  throw new Error('Gemini Live transcription only streams. Use the streaming transcription path.')
}

export const providerGoogleGeminiTranscription = defineProvider<GoogleGeminiTranscriptionConfig, 'google-gemini-transcription'>({
  id: 'google-gemini-transcription',
  name: 'Google Gemini',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.google-gemini-transcription.title'),
  description: 'aistudio.google.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.google-gemini-transcription.description'),
  tasks: ['speech-to-text', 'automatic-speech-recognition', 'asr', 'stt', 'streaming-transcription'],
  icon: 'i-lobe-icons:gemini',
  iconColor: 'i-lobe-icons:gemini-color',
  capabilities: {
    transcription: {
      protocol: 'websocket',
      generateOutput: false,
      streamOutput: true,
      streamInput: true,
    },
  },
  createProviderConfig: () => googleGeminiTranscriptionConfigSchema,
  createProvider(config) {
    const apiKey = config.apiKey.trim()
    if (!apiKey)
      throw new Error('Google Gemini API key is required.')
    const baseUrl = config.baseUrl?.trim() || DEFAULT_BASE_URL

    return {
      // The Hearing stream adapter calls `fetch` with the audio as the body and reads SSE events back.
      // This `fetch` opens one Live session per call and turns its transcripts into those events.
      // The model is callable only to satisfy `TranscriptionModel`. Each call needs its own function to hold its options.
      transcription: (model?: string) => Object.assign((): never => streamOnly(), {
        baseURL: baseUrl,
        model: model || DEFAULT_MODEL,
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          const audio = audioStreamOf(init?.body)
          const cancel = new AbortController()
          const signal = init?.signal ? AbortSignal.any([init.signal, cancel.signal]) : cancel.signal

          let closed = false
          let settled: Promise<void> | undefined
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              settled = transcribeLive({
                apiKey,
                baseUrl,
                model: model || DEFAULT_MODEL,
                audio,
                signal,
                onSnapshot: (snapshot) => {
                  if (closed)
                    return
                  controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify(snapshot satisfies TranscriptionEvent)}\n\n`))
                },
              }).then(() => {
                if (closed)
                  return
                closed = true
                controller.enqueue(sseEncoder.encode(`data: ${JSON.stringify({ delta: '', type: 'transcript.text.done' } satisfies TranscriptionEvent)}\n\n`))
                controller.close()
              }, (error: unknown) => {
                if (closed)
                  return
                closed = true
                controller.error(error)
              })
            },
            cancel: (reason) => {
              closed = true
              cancel.abort(reason)
              return settled
            },
          })

          return new Response(stream, {
            headers: {
              'Cache-Control': 'no-cache',
              'Content-Type': 'text/event-stream',
            },
          })
        },
      }),
    } satisfies GeminiTranscriptionProvider & TranscriptionProvider
  },
  validationRequiredWhen: config => Boolean(config.apiKey?.trim()),
  validators: {
    validateConfig: [
      ({ t }) => ({
        id: 'google-gemini-transcription:check-config',
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config) => {
          const valid = Boolean(config.apiKey?.trim())
          return {
            errors: valid ? [] : [{ error: new Error('API Key is required.') }],
            reason: valid ? '' : 'API Key is required.',
            reasonKey: '',
            valid,
          }
        },
      }),
    ],
  },
  extraMethods: {
    listModels: async () => [{
      id: DEFAULT_MODEL,
      name: 'Gemini Transcribe Live 1',
      provider: 'google-gemini-transcription',
      description: 'Streaming speech-to-text through the Gemini Live API.',
      capabilities: ['speech-to-text'],
    }],
  },
})
