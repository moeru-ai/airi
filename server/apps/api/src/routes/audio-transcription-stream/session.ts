import type { VoiceUsageMeter } from '../../services/domain/voice-usage'
import type { AsrMetricsSink } from './telemetry'

import { createHmac, randomUUID } from 'node:crypto'

import WebSocket from 'ws'

import { useLogger } from '@guiiai/logg'
import { errorMessageFrom, merge } from '@moeru/std'
import { ofetch } from 'ofetch'
import { nullish, number, object, optional, safeParse, string } from 'valibot'

import { createAsrSessionTelemetry } from './telemetry'

const logger = useLogger('aliyun-nls-asr').useGlobalConfig()

type AliyunNlsRegion = 'cn-shanghai' | 'cn-shanghai-internal' | 'cn-beijing' | 'cn-beijing-internal' | 'cn-shenzhen' | 'cn-shenzhen-internal'

export interface AliyunNlsCredentials {
  accessKeyId: string
  accessKeySecret: string
  appKey: string
  region: AliyunNlsRegion
}

export interface AliyunNlsToken {
  token: string
  expiresAt: number
}

interface AliyunNlsStartPayload {
  format?: 'pcm' | 'wav' | 'opus' | 'speex' | 'amr' | 'mp3' | 'aac'
  sample_rate?: 8000 | 16000
  enable_intermediate_result?: boolean
  enable_punctuation_prediction?: boolean
  enable_inverse_text_normalization?: boolean
  enable_words?: boolean
  max_sentence_silence?: number
}

const aliyunNlsServerEventSchema = object({
  header: object({
    name: string(),
    status: nullish(number()),
    status_text: nullish(string()),
  }),
  payload: optional(object({
    result: nullish(string()),
  })),
})

interface CreateAliyunNlsStreamResponseOptions {
  audioStream: ReadableStream<Uint8Array>
  credentials: AliyunNlsCredentials
  token?: AliyunNlsToken
  createToken?: (credentials: AliyunNlsCredentials) => Promise<AliyunNlsToken>
  sessionOptions?: AliyunNlsStartPayload
  websocketBaseURL?: string
  genAi?: AsrMetricsSink | null
  voiceUsage?: VoiceUsageMeter | null
  modelName?: string
}

const encoder = new TextEncoder()
const DEFAULT_SESSION_OPTIONS: AliyunNlsStartPayload = {
  format: 'pcm',
  sample_rate: 16000,
  enable_intermediate_result: true,
  enable_punctuation_prediction: true,
  enable_words: true,
}

function nlsMetaEndpointFromRegion(region: AliyunNlsRegion): URL {
  return new URL(`http://nls-meta.${region}.aliyuncs.com`)
}

function nlsWebSocketEndpointFromRegion(region: AliyunNlsRegion): URL {
  const websocketURL = new URL('/ws/v1', 'https://example.com')

  switch (region) {
    case 'cn-shanghai':
    case 'cn-beijing':
    case 'cn-shenzhen':
      websocketURL.protocol = 'wss:'
      websocketURL.hostname = `nls-gateway-${region}.aliyuncs.com`
      break
    case 'cn-shanghai-internal':
    case 'cn-beijing-internal':
    case 'cn-shenzhen-internal':
      websocketURL.protocol = 'wss:'
      websocketURL.hostname = `nls-gateway-${region}-internal.aliyuncs.com:80`
      break
  }

  return websocketURL
}

function canonicalizeQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
    .join('&')
}

function createStringToSign(method: string, path: string, canonicalQuery: string): string {
  return `${method}&${encodeURIComponent(path)}&${encodeURIComponent(canonicalQuery)}`
}

function signStringToBase64(stringToSign: string, accessKeySecret: string): string {
  return createHmac('sha1', `${accessKeySecret}&`).update(stringToSign).digest('base64')
}

function aliyunTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Requests a short-lived Aliyun NLS token for a realtime transcription session.
 */
export async function createAliyunNlsToken(credentials: AliyunNlsCredentials): Promise<AliyunNlsToken> {
  const params: Record<string, string> = {
    AccessKeyId: credentials.accessKeyId,
    Action: 'CreateToken',
    Format: 'JSON',
    RegionId: credentials.region,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: randomUUID(),
    SignatureVersion: '1.0',
    Timestamp: aliyunTimestamp(new Date()),
    Version: '2019-02-28',
  }
  const canonicalQuery = canonicalizeQuery(params)
  const signature = encodeURIComponent(signStringToBase64(createStringToSign('POST', '/', canonicalQuery), credentials.accessKeySecret))
  const endpoint = nlsMetaEndpointFromRegion(credentials.region).toString().replace(/\/$/, '')
  const response = await ofetch<{
    Token?: { ExpireTime?: number, Id?: string }
    Message?: string
  }>(`${endpoint}/?Signature=${signature}&${canonicalQuery}`, { method: 'POST' })

  if (typeof response.Token?.Id === 'string' && typeof response.Token?.ExpireTime === 'number')
    return { token: response.Token.Id, expiresAt: response.Token.ExpireTime * 1000 }

  throw new Error(`Failed to create Aliyun NLS token: ${response.Message || 'unknown error'}`)
}

function sse(payload: { delta: string, type: 'transcript.text.delta' | 'transcript.text.done' }): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
}

function createClientEvent(credentials: AliyunNlsCredentials, name: 'StartTranscription' | 'StopTranscription', sessionId: string, payload?: AliyunNlsStartPayload) {
  return JSON.stringify({
    header: {
      appkey: credentials.appKey,
      message_id: randomUUID().replaceAll('-', ''),
      task_id: sessionId,
      namespace: 'SpeechTranscriber',
      name,
    },
    payload,
  })
}

async function writeAudioToUpstream(
  audioStream: ReadableStream<Uint8Array>,
  ws: WebSocket,
  credentials: AliyunNlsCredentials,
  sessionId: string,
  onReader: (reader: ReadableStreamDefaultReader<Uint8Array> | undefined) => void,
  isCancelled: () => boolean,
  onSent: (bytes: number) => void,
) {
  const reader = audioStream.getReader()
  onReader(reader)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (value && !isCancelled() && ws.readyState === WebSocket.OPEN) {
        ws.send(value, { binary: true })
        onSent(value.byteLength)
      }
    }
  }
  finally {
    onReader(undefined)
    reader.releaseLock()
    if (!isCancelled() && ws.readyState === WebSocket.OPEN)
      ws.send(createClientEvent(credentials, 'StopTranscription', sessionId))
  }
}

/**
 * Streams client microphone PCM through Aliyun NLS and returns xsai-compatible SSE transcript deltas.
 *
 * Use when:
 * - AIRI owns the Aliyun NLS credentials server-side.
 * - The browser uploads a realtime audio `ReadableStream` and expects transcript deltas.
 *
 * Expects:
 * - `audioStream` contains 16 kHz PCM chunks by default, matching the Hearing worklet output.
 *
 * Returns:
 * - A `text/event-stream` response consumable by the shared `streamTranscription` adapter.
 */
export function createAliyunNlsStreamResponse(options: CreateAliyunNlsStreamResponseOptions): Response {
  const telemetry = createAsrSessionTelemetry({
    genAi: options.genAi,
    voiceUsage: options.voiceUsage,
    provider: 'aliyun-nls',
    model: options.modelName ?? 'aliyun-nls',
  })
  let cancelled = false
  let finished = false
  let started = false
  let upstream: WebSocket | undefined
  let audioReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let token: AliyunNlsToken
      try {
        if (options.token) {
          token = options.token
        }
        else {
          const createToken = options.createToken ?? createAliyunNlsToken
          token = await createToken(options.credentials)
        }
      }
      catch (error) {
        const message = errorMessageFrom(error) ?? 'Failed to create Aliyun NLS token'
        logger.withError(error).warn('Aliyun NLS token creation failed inside stream')
        telemetry.fail('token_error', message)
        finished = true
        if (!cancelled)
          controller.error(error instanceof Error ? error : new Error(message))
        return
      }
      if (cancelled)
        return
      const sessionId = randomUUID().replaceAll('-', '')
      const upstreamURL = new URL(options.websocketBaseURL ?? nlsWebSocketEndpointFromRegion(options.credentials.region))
      upstreamURL.searchParams.set('token', token.token)

      const ws = new WebSocket(upstreamURL)
      upstream = ws

      ws.on('open', () => {
        if (cancelled) {
          ws.close(1000, 'client_cancelled')
          return
        }
        ws.send(createClientEvent(options.credentials, 'StartTranscription', sessionId, merge(DEFAULT_SESSION_OPTIONS, options.sessionOptions)))
      })

      ws.on('message', (data, isBinary) => {
        if (cancelled || finished || isBinary)
          return
        let raw: unknown
        try {
          raw = JSON.parse(data.toString())
        }
        catch {
          return
        }
        const parsed = safeParse(aliyunNlsServerEventSchema, raw)
        if (!parsed.success) {
          logger.withFields({ issues: parsed.issues.length }).warn('Ignoring malformed Aliyun NLS server event')
          return
        }
        const event = parsed.output
        switch (event.header.name) {
          case 'TranscriptionStarted':
            started = true
            void writeAudioToUpstream(
              options.audioStream,
              ws,
              options.credentials,
              sessionId,
              (reader) => { audioReader = reader },
              () => cancelled || finished,
              telemetry.addAudioBytes,
            ).catch((error) => {
              if (cancelled || finished)
                return
              const message = errorMessageFrom(error) ?? 'Failed to read audio stream'
              logger.withError(error).warn('Aliyun NLS audio stream read failed')
              telemetry.fail('audio_read_failed', message)
              finished = true
              controller.error(error)
              ws.close(1011, 'audio_read_failed')
            })
            break
          case 'SentenceEnd': {
            const text = event.payload?.result ? `${event.payload.result}\n` : ''
            if (text)
              controller.enqueue(sse({ delta: text, type: 'transcript.text.delta' }))
            controller.enqueue(sse({ delta: '', type: 'transcript.text.done' }))
            break
          }
          case 'TranscriptionCompleted':
            finished = true
            telemetry.complete()
            void audioReader?.cancel()
            controller.close()
            ws.close(1000, 'completed')
            break
          case 'TaskFailed': {
            const detail = event.header.status_text || String(event.header.status ?? 'unknown')
            const error = new Error(`Aliyun NLS task failed: ${detail}`)
            logger.withFields({ status: event.header.status, detail }).warn('Aliyun NLS task failed')
            finished = true
            telemetry.fail('task_failed', error.message)
            void audioReader?.cancel()
            controller.error(error)
            ws.close(1000, 'task_failed')
            break
          }
        }
      })

      ws.on('error', (error) => {
        logger.withError(error).warn('Aliyun NLS upstream websocket error')
        finished = true
        telemetry.fail('ws_error', error.message)
        void audioReader?.cancel()
        if (!cancelled)
          controller.error(error)
      })

      ws.on('close', (code) => {
        const wasFinished = finished
        finished = true
        void audioReader?.cancel()
        if (cancelled)
          return
        if (!wasFinished) {
          logger.withFields({ code, started }).warn('Aliyun NLS upstream closed before TranscriptionCompleted')
          telemetry.fail('upstream_closed_early', `Aliyun NLS closed with code ${code}`)
        }
        try {
          controller.close()
        }
        catch {}
      })
    },
    cancel() {
      cancelled = true
      telemetry.cancel()
      if (audioReader)
        void audioReader.cancel()
      else if (!options.audioStream.locked)
        void options.audioStream.cancel()

      if (upstream?.readyState === WebSocket.OPEN)
        upstream.close(1000, 'client_cancelled')
      else if (upstream?.readyState === WebSocket.CONNECTING)
        upstream.terminate()
    },
  })

  return new Response(body, {
    headers: {
      'Cache-Control': 'no-cache',
      'Content-Type': 'text/event-stream',
    },
  })
}
