import type { PcmBlock } from '@proj-airi/pipelines-audio'

import { createPushStream } from '@proj-airi/stream-kit'
import { expect, it, vi } from 'vitest'

import { decodePcm16, Pcm16Encoder } from './pcm-stream'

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
