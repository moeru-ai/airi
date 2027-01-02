import { describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'

import { useLipSync } from './lip-sync'

describe('speech lip sync', () => {
  it('ignores leading noise, holds closures and clears the pose before reconnecting', async () => {
    expect(globalThis.crossOriginIsolated).toBe(false)
    const context = new AudioContext()
    await context.resume()
    const mix = context.createGain()
    const speaking = shallowRef(true)
    const scope = effectScope()
    const released = Promise.withResolvers<void>()
    const disconnect = vi.fn(async (node: AudioNode) => {
      await released.promise
      mix.disconnect(node)
    })
    const connect = vi.fn((node: AudioNode) => {
      mix.connect(node)
      return () => disconnect(node)
    })
    const sample = scope.run(() => useLipSync(context, speaking, () => connect))!

    try {
      await expect.poll(() => connect.mock.calls.length, { timeout: 10000 }).toBe(1)
      expect(sample()).toBeUndefined()

      // A faint tone produces low speech scores even when the mouth stays closed.
      const tone = context.createOscillator()
      mix.gain.value = Math.SQRT2 * 10 ** (-90 / 20) // -90 dBFS RMS
      tone.connect(mix)
      tone.start()
      const end = context.currentTime + 0.25
      while (context.currentTime < end) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        expect(sample()).toBeUndefined()
      }
      tone.stop()
      mix.gain.value = 1

      // Sweep a harmonic source through a vowel resonance. A pure sine has no vocal formants.
      const voice = context.createOscillator()
      voice.type = 'sawtooth'
      voice.frequency.value = 115
      const pitch = context.createOscillator()
      pitch.frequency.value = 4
      const depth = context.createGain()
      depth.gain.value = 12
      pitch.connect(depth).connect(voice.frequency)
      const formant = context.createBiquadFilter()
      formant.type = 'bandpass'
      formant.frequency.value = 730
      formant.Q.value = 6
      voice.connect(formant).connect(mix)
      pitch.start()
      voice.start()
      await expect.poll(() => sample()?.open).toBeGreaterThan(0.01)

      mix.gain.value = 0
      await expect.poll(() => sample()?.vowels).toEqual([0, 0, 0, 0, 0])
      mix.gain.value = 1
      await expect.poll(() => sample()?.open).toBeGreaterThan(0.01)

      speaking.value = false
      expect(disconnect).toHaveBeenCalledOnce()
      expect(sample()).toBeUndefined()
      mix.gain.value = 0
      speaking.value = true
      expect(sample()).toBeUndefined()
      // Plugin disposal can outlast several worklet frames. A cancelled start must stay cancelled.
      await new Promise(resolve => requestAnimationFrame(resolve))
      expect(connect).toHaveBeenCalledOnce()
      speaking.value = false
      speaking.value = true
      released.resolve()
      await expect.poll(() => connect.mock.calls.length).toBe(2)
      expect(connect.mock.calls[0][0]).toBe(connect.mock.calls[1][0])
      expect(sample()).toBeUndefined()

      mix.gain.value = 1
      await expect.poll(() => sample()?.open).toBeGreaterThan(0.01)
      scope.stop()
      expect(disconnect).toHaveBeenCalledTimes(2)
      expect(sample()).toBeUndefined()
      expect(context.state).toBe('running')
    }
    finally {
      released.resolve()
      scope.stop()
      await context.close()
    }
  })

  it('waits for a running context and detaches replaced and closed playback sources', async () => {
    const context = new AudioContext()
    await context.suspend()
    const scope = effectScope()
    const detachFirst = vi.fn()
    const detachSecond = vi.fn()
    const first = vi.fn(() => detachFirst)
    const second = vi.fn(() => detachSecond)
    const connector = shallowRef(first)
    scope.run(() => useLipSync(context, shallowRef(true), () => connector.value))

    try {
      expect(first).not.toHaveBeenCalled()
      await context.resume()
      await expect.poll(() => first.mock.calls.length, { timeout: 10000 }).toBe(1)
      connector.value = second
      await expect.poll(() => second.mock.calls.length, { timeout: 10000 }).toBe(1)
      expect(detachFirst).toHaveBeenCalledOnce()

      await context.close()
      await expect.poll(() => detachSecond.mock.calls.length).toBe(1)
      scope.stop()
      expect(detachSecond).toHaveBeenCalledOnce()
    }
    finally {
      scope.stop()
      if (context.state !== 'closed')
        await context.close()
    }
  })
})
