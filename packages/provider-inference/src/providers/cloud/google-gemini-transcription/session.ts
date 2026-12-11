import type { LiveServerMessage, Session } from '@google/genai'

import type { StreamTranscriptionSnapshot } from '../../../types'

import { GoogleGenAI, Modality } from '@google/genai'
import { encodeBase64 } from '@moeru/std/base64'

type AudioChunk = ArrayBuffer | ArrayBufferView

/** Hearing encodes streaming input as 16 kHz mono PCM16, which the Live API accepts as is. */
const SAMPLE_RATE = 16000
const BYTES_PER_SECOND = SAMPLE_RATE * 2
/** The Live API asks for audio in chunks of about 100 ms. */
const CHUNK_BYTES = BYTES_PER_SECOND / 10
/**
 * How long to wait for the last transcript after the audio ends.
 *
 * NOTICE:
 * The Live API sends no message that marks a transcription as complete. After `audioStreamEnd`
 * it sends the final `inputTranscription` of the open speech segment, if there is one.
 * Source: https://aistudio.google.com/docs/live-api/live-transcribe
 * Removal condition: the Live API sends an explicit end-of-transcription message.
 */
const FINAL_TRANSCRIPT_TIMEOUT_MS = 3000

export interface LiveTranscriptionOptions {
  apiKey: string
  /** Gemini API host. The SDK adds the WebSocket path. */
  baseUrl?: string
  model: string
  /** 16 kHz mono PCM16, or a WAV file with that format. */
  audio: ReadableStream<AudioChunk>
  signal?: AbortSignal
  /** Receives the full transcript each time it changes. */
  onSnapshot: (snapshot: StreamTranscriptionSnapshot) => void
}

function createDeferred() {
  let resolve!: () => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  // The session can fail while nothing awaits the promise yet. The caller still sees the error through `promise`.
  promise.catch(() => {})
  return { promise, resolve, reject }
}

function toBytes(chunk: AudioChunk) {
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  return new Uint8Array(chunk)
}

function concatBytes(left: Uint8Array, right: Uint8Array) {
  if (left.byteLength === 0)
    return right
  const bytes = new Uint8Array(left.byteLength + right.byteLength)
  bytes.set(left)
  bytes.set(right, left.byteLength)
  return bytes
}

function asciiAt(bytes: Uint8Array, offset: number) {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4))
}

/**
 * Finds where the samples start in a WAV file.
 *
 * Returns `undefined` until `bytes` contains the whole header.
 *
 * @example
 * wavDataOffset(new Uint8Array(wavFile))
 * // => 44
 */
function wavDataOffset(bytes: Uint8Array): number | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // RIFF header: "RIFF", file size, "WAVE". Chunks follow as id, little-endian size, payload padded to an even size.
  let offset = 12
  while (offset + 8 <= bytes.byteLength) {
    if (asciiAt(bytes, offset) === 'data')
      return offset + 8
    const size = view.getUint32(offset + 4, true)
    offset += 8 + size + (size % 2)
  }
  return undefined
}

/**
 * Turns uploaded audio into 100 ms PCM16 chunks.
 *
 * Hearing sends raw PCM16 from the microphone. The settings page test sends a WAV recording,
 * so a leading WAV header is removed. State: `mode` moves from `detect` to `pcm` once, through
 * `wav-header` for WAV input. `pending` holds bytes that do not fill a chunk yet.
 */
function createPcmChunker() {
  let mode: 'detect' | 'wav-header' | 'pcm' = 'detect'
  let pending: Uint8Array = new Uint8Array(0)

  function push(chunk: Uint8Array): Uint8Array[] {
    let bytes = concatBytes(pending, chunk)
    if (mode === 'detect') {
      if (bytes.byteLength < 4) {
        pending = bytes
        return []
      }
      mode = asciiAt(bytes, 0) === 'RIFF' ? 'wav-header' : 'pcm'
    }
    if (mode === 'wav-header') {
      const offset = wavDataOffset(bytes)
      if (offset === undefined) {
        pending = bytes
        return []
      }
      bytes = bytes.subarray(offset)
      mode = 'pcm'
    }

    const chunks: Uint8Array[] = []
    let offset = 0
    for (; offset + CHUNK_BYTES <= bytes.byteLength; offset += CHUNK_BYTES)
      chunks.push(bytes.slice(offset, offset + CHUNK_BYTES))
    pending = bytes.slice(offset)
    return chunks
  }

  function flush(): Uint8Array[] {
    if (mode !== 'pcm')
      return []
    // A PCM16 sample is two bytes. An odd trailing byte is not a complete sample.
    const rest = pending.subarray(0, pending.byteLength - (pending.byteLength % 2))
    pending = new Uint8Array(0)
    return rest.byteLength > 0 ? [rest] : []
  }

  return { push, flush }
}

/**
 * Streams audio to a Gemini Live transcription model and reports the transcript as it changes.
 *
 * One call owns one Live session. It resolves after the audio stream ends and the last transcript
 * arrives, and it rejects if the socket closes early, the server reports an error, or `signal` aborts.
 * The session and the audio reader are released in every case.
 *
 * Call stack:
 *
 * transcribeLive
 *   -> GoogleGenAI.live.connect (resolves after `setupComplete`)
 *   -> pumpAudio -> Session.sendRealtimeInput
 *   -> handleMessage -> {@link LiveTranscriptionOptions.onSnapshot}
 */
export async function transcribeLive(options: LiveTranscriptionOptions): Promise<void> {
  const { apiKey, baseUrl, model, audio, signal, onSnapshot } = options
  signal?.throwIfAborted()

  // Completed speech segments, in order. VERBATIM mode sends each segment once, so they are appended.
  const segments: string[] = []
  // The volatile text of the open segment. A final `inputTranscription` replaces it.
  let interim = ''
  let audioEnded = false
  let sentBytes = 0
  let finalTimer: ReturnType<typeof setTimeout> | undefined
  const finished = createDeferred()

  function emit(isFinal: boolean) {
    onSnapshot({
      type: 'transcript.text.snapshot',
      text: [...segments, interim].map(text => text.trim()).filter(Boolean).join('\n'),
      isFinal,
      locale: 'und',
      startMilliseconds: 0,
      durationMilliseconds: sentBytes / BYTES_PER_SECOND * 1000,
    })
  }

  function waitForFinalTranscript() {
    clearTimeout(finalTimer)
    finalTimer = setTimeout(finished.resolve, FINAL_TRANSCRIPT_TIMEOUT_MS)
  }

  function handleMessage(message: LiveServerMessage) {
    const content = message.serverContent
    if (!content)
      return

    if (content.interimInputTranscription) {
      interim = content.interimInputTranscription.text ?? ''
      emit(false)
    }
    if (content.inputTranscription) {
      segments.push(content.inputTranscription.text ?? '')
      interim = ''
      emit(true)
    }

    if (!audioEnded)
      return
    // After the audio ends, a final segment or a completed turn is the last transcript of this session.
    if (content.inputTranscription || content.turnComplete || content.generationComplete)
      finished.resolve()
    else
      waitForFinalTranscript()
  }

  const abort = () => finished.reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
  signal?.addEventListener('abort', abort, { once: true })

  const client = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta', ...(baseUrl ? { baseUrl } : {}) },
  })
  const connecting = client.live.connect({
    model,
    config: {
      responseModalities: [Modality.TEXT],
      // An empty config keeps VERBATIM mode and automatic language detection.
      inputAudioTranscription: {},
    },
    callbacks: {
      onmessage: handleMessage,
      onerror: event => finished.reject(new Error(`Gemini Live transcription failed: ${event.message || 'WebSocket error'}`)),
      onclose: (event) => {
        // A close after the audio ended is the normal end of the session.
        if (audioEnded) {
          finished.resolve()
          return
        }
        finished.reject(new Error(`Gemini Live transcription closed (${event.code}): ${event.reason || 'no reason given'}`))
      },
    },
  })

  let session: Session | undefined
  const reader = audio.getReader()
  try {
    // `connect` waits for `setupComplete`. A rejected key closes the socket first, so `finished` ends the wait.
    session = await Promise.race([connecting, finished.promise.then(() => undefined)])
    if (!session)
      return

    const chunker = createPcmChunker()
    const send = (chunk: Uint8Array) => {
      session!.sendRealtimeInput({ audio: { data: encodeBase64(chunk), mimeType: `audio/pcm;rate=${SAMPLE_RATE}` } })
      sentBytes += chunk.byteLength
    }
    const pumpAudio = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        chunker.push(toBytes(value)).forEach(send)
      }
      chunker.flush().forEach(send)
      audioEnded = true
      session!.sendRealtimeInput({ audioStreamEnd: true })
      waitForFinalTranscript()
    }

    await Promise.race([pumpAudio(), finished.promise])
    await finished.promise
  }
  finally {
    // Order: stop the timers and listeners that can settle `finished`, then release the audio, then close the socket.
    clearTimeout(finalTimer)
    signal?.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    if (session)
      session.close()
    else
      // The session can still finish its setup after an early failure. Close it when it does.
      void connecting.then(late => late.close(), () => {})
  }
}
