import { describe, expect, it, vi } from 'vitest'

import { SystemAudioLipSync } from './system-audio'

describe('system audio lip sync', () => {
  it('gates the live mouth pose independently of the input meter', async () => {
    const context = new AudioContext()
    await context.resume()
    const destination = context.createMediaStreamDestination()
    // A train of short, damped pulses excites the formants of a voiced vowel.
    const source = context.createBufferSource()
    source.buffer = context.createBuffer(1, context.sampleRate / 5, context.sampleRate)
    const samples = source.buffer.getChannelData(0)
    for (let i = 0; i < samples.length; i++) {
      const t = i / context.sampleRate
      const hz = 110 + 80 * t
      const age = (t * hz % 1) / hz
      const wave = (frequency: number) => Math.sin(2 * Math.PI * frequency * age)
      samples[i] = (0.038 * wave(730) + 0.022 * wave(1090) + 0.01 * wave(2440)) * Math.exp(-300 * age)
    }
    source.loop = true
    source.connect(destination)
    source.start()

    const session = new SystemAudioLipSync(async () => destination.stream)
    const onOutput = vi.fn()

    try {
      await session.start({ inputVolumeThreshold: 1 }, { onOutput, onEnded: vi.fn() })
      await expect.poll(() => onOutput.mock.lastCall?.[0].inputLevel).toBeGreaterThan(0)
      expect(onOutput.mock.lastCall?.[0].inputLevel).toBeLessThan(1)
      expect(onOutput.mock.lastCall?.[0].mouthOpen).toBe(0)
      expect(onOutput.mock.lastCall?.[0].mouthForm).toBe(0)

      session.updateOptions({ inputVolumeThreshold: 0 })
      await expect.poll(() => onOutput.mock.lastCall?.[0].mouthOpen).toBeGreaterThan(0.1)
      await expect.poll(() => Math.abs(onOutput.mock.lastCall?.[0].mouthForm)).toBeGreaterThan(0.01)

      session.updateOptions({ inputVolumeThreshold: 1 })
      await expect.poll(() => onOutput.mock.lastCall?.[0].mouthOpen).toBe(0)
      expect(onOutput.mock.lastCall?.[0].mouthForm).toBe(0)
      expect(onOutput.mock.lastCall?.[0].inputLevel).toBeGreaterThan(0)
      session.stop()
      expect(onOutput).toHaveBeenLastCalledWith({ inputLevel: 0, mouthOpen: 0, mouthForm: 0 })
      expect(destination.stream.getAudioTracks()[0].readyState).toBe('ended')
    }
    finally {
      session.stop()
      await context.close()
    }
  })

  it('stops tracks returned after a cancelled capture', async () => {
    const context = new AudioContext()
    const destination = context.createMediaStreamDestination()
    const track = destination.stream.getAudioTracks()[0]
    const capture = Promise.withResolvers<MediaStream>()
    const selectStream = vi.fn(() => capture.promise)
    const session = new SystemAudioLipSync(selectStream)
    const options = { inputVolumeThreshold: 0.08 }
    const callbacks = { onOutput: vi.fn(), onEnded: vi.fn() }
    const starting = session.start(options, callbacks)

    try {
      session.stop()
      const queued = session.start(options, callbacks)
      session.stop()
      capture.resolve(destination.stream)
      await Promise.all([starting, queued])
      expect(track.readyState).toBe('ended')
      expect(selectStream).toHaveBeenCalledOnce()
    }
    finally {
      session.stop()
      await context.close()
    }
  })
})
