import type { TranscriptionProvider } from '@proj-airi/provider-inference'
import type { TranscriptionEvent, TranscriptionModel } from '@xsai/audio'

import type { StreamTranscriptionSnapshot } from '../../stream-transcription'
import type { EventStartTranscription, ServerEvent, ServerEvents } from './session'

import { tryCatch } from '@moeru/std'
import { timeout as promiseTimeout } from 'es-toolkit/promise'

import { createAliyunNLSSession } from './session'
import { nlsWebSocketEndpointFromRegion } from './utils'

type SessionOptions = NonNullable<Parameters<typeof createAliyunNLSSession>[3]>
type AudioChunk = ArrayBuffer | ArrayBufferView

function eventListenerOf(type: string, listener: EventListenerOrEventListenerObject, on?: EventTarget, options?: AddEventListenerOptions) {
  return {
    on: () => on?.addEventListener(type, listener, options),
    off: () => on?.removeEventListener(type, listener, options),
  }
}

function promiseOfAbortSignal(signal?: AbortSignal) {
  if (!signal)
    return null
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))

  return new Promise<never>((_, reject) => {
    const handler = () => {
      signal.removeEventListener('abort', handler)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }

    signal.addEventListener('abort', handler, { once: true })
  })
}

function createWaiter(timeoutMs: number, abortSignal?: AbortSignal) {
  let resolve!: () => void
  let reject!: (reason?: unknown) => void
  const deferred = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })

  function wait() {
    return Promise.race([
      deferred,
      timeoutMs > 0 ? promiseTimeout(timeoutMs) : deferred,
      abortSignal ? promiseOfAbortSignal(abortSignal) : deferred,
    ]) as Promise<void>
  }

  return {
    wait,
    trigger: () => resolve?.(),
    cancel: (reason?: unknown) => reject?.(reason),
  }
}

const DEFAULT_SESSION_OPTIONS: EventStartTranscription['payload'] = {
  enable_intermediate_result: true,
  format: 'pcm',
  sample_rate: 16000,
}

export interface AliyunRealtimeSpeechExtraOptions {
  region?: SessionOptions['region']
  abortSignal?: AbortSignal
  sessionOptions?: EventStartTranscription['payload']
  inputAudioStream?: ReadableStream<AudioChunk>
  hooks?: {
    onWebSocketConnecting?: () => Promise<void> | void
    onWebSocketOpen?: () => Promise<void> | void
    onWebSocketClose?: (code: number, reason: string) => Promise<void> | void
    onWebSocketError?: (event: Event) => Promise<void> | void
    onServerEvent?: (event: ServerEvent) => Promise<void> | void
  }
  onSessionTerminated?: (error?: unknown) => Promise<void> | void
}

export interface CreateAliyunStreamTranscriptionOptions extends AliyunRealtimeSpeechExtraOptions {
  accessKeyId: string
  accessKeySecret: string
  appKey: string
  audioStream: ReadableStream<AudioChunk>
}

export interface AliyunStreamTranscriptionHandle {
  close: () => Promise<void>
}

function toArrayBuffer(chunk: AudioChunk): ArrayBuffer {
  if (chunk instanceof ArrayBuffer)
    return chunk

  if (ArrayBuffer.isView(chunk)) {
    if (chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength)
      return chunk.buffer as ArrayBuffer

    return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer
  }

  throw new TypeError('Unsupported audio chunk type for Aliyun streaming transcription')
}

const sseEncoder = new TextEncoder()

type AliyunTranscriptionSSEEvent
  = | StreamTranscriptionSnapshot
    | { delta: string, type: 'transcript.text.done' }

function encodeSSE(payload: AliyunTranscriptionSSEEvent): Uint8Array {
  return sseEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
}

interface InternalRealtimeOptions extends CreateAliyunStreamTranscriptionOptions {
  onTranscriptSnapshot?: (snapshot: StreamTranscriptionSnapshot) => Promise<void> | void
  idleTimeoutMs?: number
  stopAckTimeoutMs?: number
}

async function startRealtimeSession(options: InternalRealtimeOptions): Promise<AliyunStreamTranscriptionHandle> {
  const {
    accessKeyId,
    accessKeySecret,
    appKey,
    region,
    sessionOptions,
    audioStream,
    abortSignal,
    hooks,
    onSessionTerminated,
    onTranscriptSnapshot,
    idleTimeoutMs = 8000,
    stopAckTimeoutMs = 2000,
  } = options

  const session = createAliyunNLSSession(accessKeyId, accessKeySecret, appKey, { region })
  const reader = audioStream.getReader()
  const url = await session.websocketUrl()

  await tryCatch(() => hooks?.onWebSocketConnecting?.())

  const websocket = new WebSocket(url)
  websocket.binaryType = 'arraybuffer'

  const abortHandler = abortSignal
    ? eventListenerOf('abort', () => cleanup(abortSignal.reason ?? new DOMException('Aborted', 'AbortError')), abortSignal, { once: true })
    : undefined

  abortHandler?.on()

  const stopWaiter = createWaiter(stopAckTimeoutMs, abortSignal)
  let stopping = false
  let cleanupPromise: Promise<void> | undefined
  const sentenceStartMillisecondsByIndex = new Map<number, number>()
  const sentenceTextByIndex = new Map<number, string>()

  function transcriptSnapshot(
    payload: Pick<ServerEvents['TranscriptionResultChanged'], 'index' | 'result' | 'time'>,
    isFinal: boolean,
  ): StreamTranscriptionSnapshot {
    sentenceTextByIndex.set(payload.index, payload.result)
    const orderedText = [...sentenceTextByIndex.entries()]
      .sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
      .map(([, text]) => text.trim())
      .filter(Boolean)
      .join('\n')
    const startMilliseconds = Math.min(...sentenceStartMillisecondsByIndex.values(), payload.time)

    return {
      type: 'transcript.text.snapshot',
      text: orderedText,
      isFinal,
      locale: 'und',
      startMilliseconds,
      durationMilliseconds: Math.max(0, payload.time - startMilliseconds),
    }
  }

  async function requestStop(reason?: unknown) {
    if (stopping)
      return
    stopping = true
    try {
      if (websocket?.readyState === WebSocket.OPEN)
        await tryCatch(() => session.stop(websocket))

      await Promise.race([
        stopWaiter.wait(),
        new Promise(resolve => setTimeout(resolve, stopAckTimeoutMs)),
      ])
    }
    catch (error) {
      await cleanup(error, { sendStop: false })
      return
    }

    await cleanup(reason, { sendStop: false })
  }

  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const bumpIdle = () => {
    if (idleTimer)
      clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      void requestStop(new DOMException('Idle timeout', 'AbortError'))
    }, idleTimeoutMs)
  }

  bumpIdle()

  function cleanup(error?: unknown, options?: { sendStop?: boolean, closeSocket?: boolean }) {
    if (cleanupPromise)
      return cleanupPromise

    cleanupPromise = (async () => {
      const { sendStop = true, closeSocket = true } = options ?? {}
      abortHandler?.off()
      await tryCatch(async () => await reader.cancel())

      if (websocket && closeSocket) {
        switch (websocket.readyState) {
          case WebSocket.OPEN:
            if (sendStop)
              await tryCatch(() => session.stop(websocket))
            websocket.close(1000, 'client closed')
            break
          case WebSocket.CONNECTING:
            websocket.close(1000, 'client closed')
            break
          default:
            // If the server has already initiated closure, avoid sending another close frame.
            break
        }
      }

      await onSessionTerminated?.(error)
    })()

    return cleanupPromise
  }

  const handle: AliyunStreamTranscriptionHandle = {
    close: async () => await cleanup(new DOMException('Closed', 'AbortError')),
  }

  async function onTranscriptionStarted() {
    try {
      while (true) {
        if (abortSignal?.aborted) {
          break
        }

        const { done, value } = await reader.read()
        if (done)
          break
        if (value)
          websocket!.send(toArrayBuffer(value))

        bumpIdle()
      }

      // The VAD-owned audio stream closes only after speech is complete. End
      // NLS immediately so it returns its final sentence before the next VAD segment.
      await requestStop()
    }
    catch (error) {
      await cleanup(error)
    }
  }

  async function onMessage(message: MessageEvent) {
    const data = JSON.parse(message.data)
    session.onEvent(data, async (event: ServerEvent) => {
      await tryCatch(async () => await hooks?.onServerEvent?.(event))

      bumpIdle()

      try {
        switch (event.header.name) {
          case 'TranscriptionStarted':
            onTranscriptionStarted()
            break
          case 'SentenceBegin': {
            const payload = event.payload as ServerEvents['SentenceBegin']
            sentenceStartMillisecondsByIndex.set(payload.index, payload.time)
            break
          }
          case 'TranscriptionResultChanged': {
            const payload = event.payload as ServerEvents['TranscriptionResultChanged']
            await onTranscriptSnapshot?.(transcriptSnapshot(payload, false))
            break
          }
          case 'SentenceEnd': {
            const payload = event.payload as ServerEvents['SentenceEnd']
            sentenceStartMillisecondsByIndex.set(payload.index, payload.begin_time)
            await onTranscriptSnapshot?.(transcriptSnapshot(payload, true))
            break
          }
          case 'TranscriptionCompleted':
            stopWaiter.trigger()
            await cleanup(undefined, { sendStop: false, closeSocket: false })
            break
          default:
            break
        }
      }
      catch (error) {
        await cleanup(error)
      }
    })
  }

  async function onOpen() {
    await tryCatch(() => hooks?.onWebSocketOpen?.())

    session.start(websocket!, {
      ...DEFAULT_SESSION_OPTIONS,
      ...sessionOptions,
    })
  }

  websocket.onerror = event => tryCatch(() => hooks?.onWebSocketError?.(event))
  websocket.onclose = (close) => {
    stopWaiter.trigger()
    return tryCatch(() => hooks?.onWebSocketClose?.(close?.code ?? 1006, close?.reason ?? ''))
  }
  websocket.onopen = () => tryCatch(async () => onOpen())
  websocket.onmessage = event => tryCatch(async () => onMessage(event))

  if (abortSignal?.aborted)
    throw abortSignal.reason ?? new DOMException('Aborted', 'AbortError')

  return handle
}

export function createAliyunNLSProvider(
  accessKeyId: string,
  accessKeySecret: string,
  appKey: string,
  options?: {
    region?: SessionOptions['region']
  },
): TranscriptionProvider<AliyunRealtimeSpeechExtraOptions> & {
  dispose: () => Promise<void>
  // TODO: Remove speech() once the devtools transcription page migrates to transcription().
  speech: (model: string, extraOptions?: AliyunRealtimeSpeechExtraOptions) => {
    baseURL: string | URL
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    model: string
  }
} {
  function createSseFetch(extraOptions?: AliyunRealtimeSpeechExtraOptions) {
    return async (_request: RequestInfo | URL, init?: RequestInit) => {
      const streamSource = (init?.body ?? extraOptions?.inputAudioStream)
      if (!(streamSource instanceof ReadableStream))
        throw new TypeError('Audio stream must be provided as a ReadableStream for Aliyun NLS streaming transcription.')

      let sessionHandle: AliyunStreamTranscriptionHandle | undefined
      let controllerClosed = false

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          startRealtimeSession({
            accessKeyId,
            accessKeySecret,
            appKey,
            region: extraOptions?.region ?? options?.region,
            sessionOptions: extraOptions?.sessionOptions,
            audioStream: streamSource as ReadableStream<AudioChunk>,
            abortSignal: extraOptions?.abortSignal || init?.signal || undefined,
            hooks: extraOptions?.hooks,
            onSessionTerminated: async (sessionError) => {
              controllerClosed = true
              try {
                await extraOptions?.onSessionTerminated?.(sessionError)
                if (sessionError) {
                  controller.error(sessionError instanceof Error ? sessionError : new Error(String(sessionError)))
                  return
                }

                controller.enqueue(encodeSSE({ delta: '', type: 'transcript.text.done' }))
                controller.close()
              }
              catch (error) {
                console.error('error in onSessionTerminated hook:', error)
                controller.error(error instanceof Error ? error : new Error(String(error)))
              }
            },
            onTranscriptSnapshot: async (snapshot) => {
              controller.enqueue(encodeSSE(snapshot))
            },
          }).then((handle) => {
            sessionHandle = handle
          }).catch(async (error) => {
            controllerClosed = true
            try {
              await extraOptions?.onSessionTerminated?.(error)
            }
            finally {
              controller.error(error instanceof Error ? error : new Error(String(error)))
            }
          })
        },
        cancel: async () => {
          if (!controllerClosed)
            await sessionHandle?.close()
        },
      })

      return new Response(stream, {
        headers: {
          'Cache-Control': 'no-cache',
          'Content-Type': 'text/event-stream',
        },
      })
    }
  }

  return {
    // TODO: Replace the augmented legacy stream props with a native v1 stream consumer once Hearing consumes TranscriptionModel streams directly.
    transcription(_model, extraOptions) {
      const transcriptionModel: TranscriptionModel = async (modelOptions) => {
        const audioStream = extraOptions?.inputAudioStream ?? modelOptions.audio.stream()
        const segments: TranscriptionEvent[] = []
        let sessionHandle: AliyunStreamTranscriptionHandle | undefined
        let lastText = ''

        const stream = new ReadableStream<TranscriptionEvent>({
          start(controller) {
            controller.enqueue({ type: 'transcription.start' })
            startRealtimeSession({
              accessKeyId,
              accessKeySecret,
              appKey,
              region: extraOptions?.region ?? options?.region,
              sessionOptions: extraOptions?.sessionOptions,
              audioStream: audioStream as ReadableStream<AudioChunk>,
              abortSignal: modelOptions.signal ?? extraOptions?.abortSignal,
              hooks: extraOptions?.hooks,
              onSessionTerminated: async (sessionError) => {
                try {
                  await extraOptions?.onSessionTerminated?.(sessionError)
                  if (sessionError) {
                    controller.error(sessionError instanceof Error ? sessionError : new Error(String(sessionError)))
                    return
                  }

                  controller.enqueue({
                    language: 'und',
                    segments: segments.filter((event): event is Extract<TranscriptionEvent, { type: 'transcription.text.segment' }> => event.type === 'transcription.text.segment'),
                    text: lastText,
                    type: 'transcription.end',
                  })
                  controller.close()
                }
                catch (error) {
                  controller.error(error instanceof Error ? error : new Error(String(error)))
                }
              },
              onTranscriptSnapshot: async (snapshot) => {
                lastText = snapshot.text
                const segment: TranscriptionEvent = {
                  endSecond: (snapshot.startMilliseconds + snapshot.durationMilliseconds) / 1000,
                  startSecond: snapshot.startMilliseconds / 1000,
                  text: snapshot.text,
                  type: 'transcription.text.segment',
                }
                segments.push(segment)
                controller.enqueue(segment)
              },
            }).then((handle) => {
              sessionHandle = handle
            }).catch(async (error) => {
              try {
                await extraOptions?.onSessionTerminated?.(error)
              }
              finally {
                controller.error(error instanceof Error ? error : new Error(String(error)))
              }
            })
          },
          cancel: async () => {
            await sessionHandle?.close()
          },
        })
        return stream
      }

      return Object.assign(transcriptionModel, {
        baseURL: nlsWebSocketEndpointFromRegion(extraOptions?.region ?? options?.region),
        fetch: createSseFetch(extraOptions),
        model: 'aliyun-nls-v1',
        ...extraOptions,
      })
    },
    speech(_model, extraOptions) {
      return {
        baseURL: nlsWebSocketEndpointFromRegion(extraOptions?.region ?? options?.region),
        fetch: createSseFetch(extraOptions),
        model: 'aliyun-nls-v1',
      }
    },
    // Allow external caches to dispose provider instances; no persistent resources to release here.
    async dispose() {

    },
  }
}
