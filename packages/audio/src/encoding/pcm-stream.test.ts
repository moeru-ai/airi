import type { PcmBlock } from '@proj-airi/pipelines-audio'

import { createPushStream } from '@proj-airi/stream-kit'
import { expect, it, vi } from 'vitest'

import { decodePcm16, detectEncodedAudio, Pcm16Encoder, readHead } from './pcm-stream'

it('converts stereo PCM incrementally and drains the resampler tail at source completion', async () => {
  const source = createPushStream<PcmBlock>()
  const encoder = new Pcm16Encoder(source.stream, { sampleRate: 16000 })
  const reader = encoder.stream.getReader()
  source.write({ range: { sourceId: 'mic', startFrame: 0, endFrame: 4800 }, sampleRate: 48000, channels: [new Float32Array(4800).fill(0.5), new Float32Array(4800).fill(0.5)] })
  const first = await reader.read()
  expect(first.value!.byteLength).toBeGreaterThan(0)
  let bytes = first.value!.byteLength
  source.close()
  while (true) {
    const result = await reader.read()
    if (result.done)
      break
    bytes += result.value.byteLength
  }
  expect(bytes).toBe(3200)
  const middle = new DataView(first.value!.buffer).getInt16(400, true)
  expect(middle).toBeGreaterThan(16000)
  expect(middle).toBeLessThan(17000)
})

it('cancels only its input stream when the encoded output is cancelled', async () => {
  const cancel = vi.fn()
  const encoder = new Pcm16Encoder(new ReadableStream<PcmBlock>({ cancel }), { sampleRate: 16000 })
  await encoder.stream.cancel('request cancelled')
  expect(cancel).toHaveBeenCalledWith('request cancelled')
})

it('decodes PCM16 bytes into consecutive blocks when a chunk splits a sample', async () => {
  const bytes = createPushStream<Uint8Array>()
  const reader = decodePcm16(bytes.stream, { sampleRate: 24000 }).getReader()
  // 0x4000 is 0.5, and 0x8000 is -1. The second chunk starts with the high byte of the second sample.
  bytes.write(new Uint8Array([0x00, 0x40, 0x00]))
  const first = await reader.read()
  bytes.write(new Uint8Array([0x80, 0x00, 0x00]))
  const second = await reader.read()
  bytes.close()

  expect(first.value!.sampleRate).toBe(24000)
  expect(Array.from(first.value!.channels[0])).toEqual([0.5])
  expect(Array.from(second.value!.channels[0])).toEqual([-1, 0])
  expect(second.value!.range.sourceId).toBe(first.value!.range.sourceId)
  expect([first.value!.range.startFrame, first.value!.range.endFrame, second.value!.range.startFrame, second.value!.range.endFrame]).toEqual([0, 1, 1, 3])
  expect(await reader.read()).toEqual({ done: true, value: undefined })
})

it('drops a last half sample and cancels the byte stream when the blocks are cancelled', async () => {
  const halfSample = decodePcm16(new ReadableStream<Uint8Array>({
    start(output) {
      output.enqueue(new Uint8Array([0x00, 0x40, 0x01]))
      output.close()
    },
  }), { sampleRate: 24000 }).getReader()
  expect(Array.from((await halfSample.read()).value!.channels[0])).toEqual([0.5])
  expect(await halfSample.read()).toEqual({ done: true, value: undefined })

  const cancel = vi.fn()
  await decodePcm16(new ReadableStream<Uint8Array>({ cancel }), { sampleRate: 24000 }).cancel('playback stopped')
  // `pipeThrough` forwards the cancellation to its source after the returned promise settles.
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith('playback stopped'))
})

it('names encoded audio from a file tag or the content type and accepts raw PCM', () => {
  const ascii = (tag: string) => new TextEncoder().encode(tag)
  expect(detectEncodedAudio(ascii('RIFF'))).toBe('wav')
  expect(detectEncodedAudio(ascii('OggS'))).toBe('ogg')
  expect(detectEncodedAudio(ascii('fLaC'))).toBe('flac')
  expect(detectEncodedAudio(ascii('ID3\x04'), 'application/octet-stream')).toBe('mp3')
  // An MPEG frame header without an ID3 tag, and ADTS AAC, are known only from the content type.
  expect(detectEncodedAudio(new Uint8Array([0xFF, 0xFB, 0x90, 0x64]), 'audio/mpeg; charset=binary')).toBe('mp3')
  expect(detectEncodedAudio(new Uint8Array([0xFF, 0xF1, 0x58, 0x80]), 'Audio/AAC')).toBe('aac')
  expect(detectEncodedAudio(new Uint8Array([0x00, 0x00]), 'audio/wav')).toBe('wav')
  // PCM16 -1 then -32 also looks like an MPEG layer I frame header.
  expect(detectEncodedAudio(new Uint8Array([0xFF, 0xFF, 0xE0, 0xFF]), 'application/octet-stream')).toBeUndefined()
  expect(detectEncodedAudio(new Uint8Array([0xFF, 0xFF, 0xE0, 0xFF]), 'audio/pcm')).toBeUndefined()
  expect(detectEncodedAudio(new Uint8Array([0x00, 0x00, 0x00, 0x00]), null)).toBeUndefined()
  expect(detectEncodedAudio(ascii('RIF'))).toBeUndefined()
})

it('reads the head of a byte stream across chunks and replays it before the rest', async () => {
  const bytes = createPushStream<Uint8Array>()
  bytes.write(new Uint8Array([1, 2]))
  bytes.write(new Uint8Array([3, 4, 5]))
  bytes.write(new Uint8Array([6]))
  bytes.close()

  const { head, bytes: replayed } = await readHead(bytes.stream, 4)

  expect(Array.from(head)).toEqual([1, 2, 3, 4, 5])
  expect(Array.from(new Uint8Array(await new Response(replayed).arrayBuffer()))).toEqual([1, 2, 3, 4, 5, 6])
  const short = await readHead(new Response(new Uint8Array([7])).body!, 4)
  expect(Array.from(short.head)).toEqual([7])
  expect(Array.from(new Uint8Array(await new Response(short.bytes).arrayBuffer()))).toEqual([7])
})
