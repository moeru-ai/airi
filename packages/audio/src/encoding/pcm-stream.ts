import type { create } from '@alexanderolsen/libsamplerate-js'
import type { PcmBlock } from '@proj-airi/pipelines-audio'

import { nanoid } from 'nanoid/non-secure'

import { toFloat32FromPCM16, toPCM16FromFloat32 } from './wav'

/**
 * Converts mono little-endian PCM16 bytes to PCM blocks as the bytes arrive.
 *
 * A sample that a chunk boundary splits waits for its second byte. A last odd byte is half a sample, so it is dropped.
 *
 * @example
 * const frames = decodePcm16(response.body!, { sampleRate: 24000 })
 */
export function decodePcm16(bytes: ReadableStream<Uint8Array>, options: { sampleRate: number }): ReadableStream<PcmBlock> {
  if (!Number.isFinite(options.sampleRate) || options.sampleRate <= 0)
    throw new Error('PCM input sample rate must be positive')
  const sourceId = nanoid()
  let frame = 0
  let carry: number | undefined
  return bytes.pipeThrough(new TransformStream<Uint8Array, PcmBlock>({
    transform(chunk, output) {
      let input = chunk
      if (carry !== undefined) {
        input = new Uint8Array(chunk.byteLength + 1)
        input[0] = carry
        input.set(chunk, 1)
        carry = undefined
      }
      if (input.byteLength % 2 !== 0) {
        carry = input[input.byteLength - 1]
        input = input.subarray(0, input.byteLength - 1)
      }
      if (!input.byteLength)
        return
      const samples = toFloat32FromPCM16(input)
      output.enqueue({ range: { sourceId, startFrame: frame, endFrame: frame + samples.length }, sampleRate: options.sampleRate, channels: [samples] })
      frame += samples.length
    },
  }))
}

/** Encoded audio formats that a server can send when it ignores a request for raw PCM. */
export type EncodedAudioFormat = 'wav' | 'mp3' | 'aac' | 'ogg' | 'flac'

/** {@link detectEncodedAudio} reads this many bytes. */
export const ENCODED_AUDIO_HEADER_BYTES = 4

/**
 * Names the encoded audio format that starts with `head`. Raw PCM has no header, so the result is `undefined` for it.
 *
 * An MPEG frame header must have valid version, layer, bitrate, and sample rate fields.
 * Silence in PCM16 is `0x0000` or `0xffff`, and these checks reject both.
 *
 * @example
 * detectEncodedAudio(new TextEncoder().encode('RIFF'))
 * // => 'wav'
 */
export function detectEncodedAudio(head: Uint8Array): EncodedAudioFormat | undefined {
  if (head.byteLength < ENCODED_AUDIO_HEADER_BYTES)
    return undefined
  const tag = String.fromCharCode(head[0], head[1], head[2], head[3])
  if (tag === 'RIFF')
    return 'wav'
  if (tag === 'OggS')
    return 'ogg'
  if (tag === 'fLaC')
    return 'flac'
  if (tag.startsWith('ID3'))
    return 'mp3'
  if (head[0] !== 0xFF || (head[1] & 0xE0) !== 0xE0)
    return undefined
  const layer = (head[1] >> 1) & 0x03
  // An ADTS header is an MPEG header with layer 0. Its sample rate index has 13 valid values.
  if (layer === 0)
    return (head[1] & 0x10) && ((head[2] >> 2) & 0x0F) < 13 ? 'aac' : undefined
  const version = (head[1] >> 3) & 0x03
  const bitrate = head[2] >> 4
  const sampleRate = (head[2] >> 2) & 0x03
  return version !== 1 && bitrate !== 0 && bitrate !== 0x0F && sampleRate !== 3 ? 'mp3' : undefined
}

/**
 * Reads at least `size` bytes from the start of `bytes`, or all of them when the stream is shorter.
 *
 * The returned stream yields the read bytes again, then the rest. Cancelling it cancels `bytes`.
 *
 * @example
 * const { head, bytes } = await readHead(response.body!, ENCODED_AUDIO_HEADER_BYTES)
 */
export async function readHead(bytes: ReadableStream<Uint8Array>, size: number): Promise<{ head: Uint8Array, bytes: ReadableStream<Uint8Array> }> {
  const reader = bytes.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  while (length < size) {
    const result = await reader.read()
    if (result.done)
      break
    chunks.push(result.value)
    length += result.value.byteLength
  }
  const head = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    head.set(chunk, offset)
    offset += chunk.byteLength
  }
  let replayed = !length
  return {
    head,
    bytes: new ReadableStream<Uint8Array>({
      async pull(output) {
        if (!replayed) {
          replayed = true
          output.enqueue(head)
          return
        }
        const result = await reader.read()
        if (result.done)
          output.close()
        else
          output.enqueue(result.value)
      },
      cancel: reason => reader.cancel(reason),
    }),
  }
}

/** Converts accepted PCM to mono PCM16 bytes. Each reader pull advances conversion without collecting the complete recording. */
export class Pcm16Encoder {
  readonly stream: ReadableStream<Uint8Array>
  private readonly reader: ReadableStreamDefaultReader<PcmBlock>
  private converter: Awaited<ReturnType<typeof create>> | undefined
  private inputRate: number | undefined
  private inputFrames = 0
  private outputFrames = 0
  private ended = false
  private closed = false
  private output: ReadableStreamDefaultController<Uint8Array> | undefined

  constructor(frames: ReadableStream<PcmBlock>, private readonly options: { sampleRate: number, signal?: AbortSignal }) {
    if (!Number.isFinite(options.sampleRate) || options.sampleRate <= 0)
      throw new Error('PCM output sample rate must be positive')
    this.reader = frames.getReader()
    this.stream = new ReadableStream<Uint8Array>({
      start: (output) => {
        this.output = output
        options.signal?.addEventListener('abort', this.abort, { once: true })
        if (options.signal?.aborted)
          this.abort()
      },
      pull: output => this.pull(output),
      cancel: reason => this.cancel(reason),
    })
  }

  /** Triggering workflow: encoded stream reader → source PCM → mono resampling → provider upload bytes. */
  private async pull(output: ReadableStreamDefaultController<Uint8Array>) {
    try {
      while (!this.closed) {
        if (this.ended) {
          const remaining = Math.floor(this.inputFrames * this.options.sampleRate / this.inputRate!) - this.outputFrames
          if (remaining > 0 && this.converter) {
            // NOTICE:
            // Zero extension drains filter delay without extending the accepted duration.
            // The wrapper does not expose libsamplerate's end_of_input flag.
            // Source: @alexanderolsen/libsamplerate-js/dist/module-type.d.ts, ModuleType.full.
            // Removal condition: the wrapper exposes an explicit final-input operation.
            const tail = this.converter.full(new Float32Array(Math.max(1, Math.ceil(remaining * this.inputRate! / this.options.sampleRate))))
            if (tail.length) {
              this.emit(tail.subarray(0, remaining), output)
              return
            }
            continue
          }
          output.close()
          this.release()
          return
        }
        const result = await this.reader.read()
        if (this.closed)
          return
        if (result.done) {
          this.ended = true
          continue
        }
        const block = result.value
        if (this.inputRate !== undefined && this.inputRate !== block.sampleRate)
          throw new Error('PCM sample rate changed during transcription')
        if (!block.channels.length || block.channels.some(channel => channel.length !== block.channels[0].length))
          throw new Error('Invalid PCM channel lengths')
        if (this.inputRate === undefined) {
          this.inputRate = block.sampleRate
          if (this.inputRate !== this.options.sampleRate) {
            const { create, ConverterType } = await import('@alexanderolsen/libsamplerate-js')
            this.converter = await create(1, this.inputRate, this.options.sampleRate, { converterType: ConverterType.SRC_SINC_FASTEST })
            if (this.closed) {
              this.converter.destroy()
              return
            }
          }
        }
        const mono = new Float32Array(block.channels[0].length)
        for (const channel of block.channels) {
          for (let index = 0; index < mono.length; index++)
            mono[index] += channel[index] / block.channels.length
        }
        this.inputFrames += mono.length
        const converted = this.converter ? this.converter.full(mono) : mono
        if (converted.length) {
          this.emit(converted, output)
          return
        }
      }
    }
    catch (error) {
      if (!this.closed)
        output.error(error)
      await this.cancel(error)
    }
  }

  private emit(samples: Float32Array, output: ReadableStreamDefaultController<Uint8Array>) {
    this.outputFrames += samples.length
    output.enqueue(toPCM16FromFloat32(samples))
  }

  private readonly abort = () => {
    if (!this.closed)
      this.output?.error(this.options.signal?.reason)
    void this.cancel(this.options.signal?.reason)
  }

  private async cancel(reason: unknown) {
    if (this.closed)
      return
    this.closed = true
    try {
      // A source that already errored rejects the cancel with its stored error. It has nothing left to release.
      // The abort handler cannot await this, so a rejection here was unhandled when a speech input was cancelled.
      await this.reader.cancel(reason).catch(() => {})
    }
    finally {
      this.release()
    }
  }

  private release() {
    this.closed = true
    this.options.signal?.removeEventListener('abort', this.abort)
    this.converter?.destroy()
    this.converter = undefined
    this.reader.releaseLock()
  }
}
