import { describe, expect, it, vi } from 'vitest'

import { SystemAudioLipSync } from './system-audio'

describe('system audio lip sync', () => {
  it('continues requesting fresh snapshots while the volume gate is closed', async () => {
    const context = new AudioContext()
    await context.resume()
    const destination = context.createMediaStreamDestination()
    const source = context.createOscillator()
    const gain = context.createGain()
    source.frequency.value = 600
    gain.gain.value = 0.005
    source.connect(gain).connect(destination)
    source.start()

    const session = new SystemAudioLipSync(async () => destination.stream)
    const onOutput = vi.fn()
    const postMessage = vi.spyOn(MessagePort.prototype, 'postMessage')

    try {
      await session.start({ inputVolumeThreshold: 1 }, { onOutput, onEnded: vi.fn() })
      await expect.poll(() => onOutput.mock.lastCall?.[0].inputLevel).toBeGreaterThan(0)
      expect(onOutput.mock.lastCall?.[0].inputLevel).toBeLessThan(1)
      expect(onOutput.mock.lastCall?.[0].mouthOpen).toBe(0)
      expect(postMessage).toHaveBeenCalledWith({ kind: 'snapshot' })

      postMessage.mockClear()
      await expect.poll(() => postMessage.mock.calls.some(([message]) => message?.kind === 'snapshot')).toBe(true)
      expect(onOutput.mock.lastCall?.[0].mouthForm).toBe(0)
    }
    finally {
      session.stop()
      postMessage.mockRestore()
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
