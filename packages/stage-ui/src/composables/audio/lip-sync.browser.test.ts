import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'

import { useLipSync } from './lip-sync'

// Sweep a harmonic source through a vowel resonance. A pure sine has no vocal formants.
function playVowel(output: AudioNode) {
  const { context } = output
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
  voice.connect(formant).connect(output)
  pitch.start()
  voice.start()
}

async function startSpeech() {
  const context = new AudioContext()
  const scope = effectScope()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(async () => {
    errors.mockRestore()
    scope.stop()
    await context.close()
  })
  await context.resume()
  const mix = context.createGain()
  playVowel(mix)
  const speaking = shallowRef(true)
  const disconnect = vi.fn(async (node: AudioNode) => mix.disconnect(node))
  const connect = vi.fn((node: AudioNode) => {
    mix.connect(node)
    return () => disconnect(node)
  })
  const sample = scope.run(() => useLipSync(context, speaking, () => connect))!
  await expect.poll(() => sample()?.open, { timeout: 10000 }).toBeGreaterThan(0.01)
  const first = connect.mock.calls[0][0]
  assert.instanceOf(first, AudioWorkletNode)

  async function expectRecovery() {
    expect(sample()).toBeUndefined()
    await expect.poll(() => connect.mock.calls.length, { timeout: 4000 }).toBe(2)
    expect(connect.mock.calls[1][0]).not.toBe(first)
    await expect.poll(() => sample()?.open).toBeGreaterThan(0.01)
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(first)
  }

  return { first, speaking, connect, disconnect, sample, errors, expectRecovery }
}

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

      playVowel(mix)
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

  // https://github.com/moeru-ai/airi/pull/4041#discussion_r5120549135
  // ROOT CAUSE:
  //
  // A failed reset cleared the tap without restarting setup. A lost reply blocked every later clip.
  // Replace the failed tap on error or timeout, even when the connector stays the same.
  it.each(['timeout', 'rejection'])('replaces the tap after a reset %s (PR #4041)', async (failure) => {
    const { first, speaking, expectRecovery } = await startSpeech()
    if (failure === 'timeout')
      vi.spyOn(first.port, 'postMessage').mockImplementationOnce(() => {})

    speaking.value = false
    speaking.value = true
    if (failure === 'rejection') {
      // Let disconnect finish, then fail the processor before it can acknowledge the reset.
      await Promise.resolve()
      first.dispatchEvent(new Event('processorerror'))
    }
    await expectRecovery()
  })

  it.each(['throws', 'rejects'])('replaces the tap once when disconnect %s', async (failure) => {
    const { disconnect, speaking, expectRecovery } = await startSpeech()
    const error = new Error('Failed to disconnect')
    if (failure === 'rejects') {
      disconnect.mockRejectedValueOnce(error)
    }
    else {
      disconnect.mockImplementationOnce(() => {
        throw error
      })
    }

    speaking.value = false
    speaking.value = true
    await expectRecovery()
  })

  it('recovers from a processor error during playback', async () => {
    const { first, expectRecovery } = await startSpeech()
    first.dispatchEvent(new Event('processorerror'))
    first.dispatchEvent(new Event('error'))
    await expectRecovery()
  })

  it('waits for the next utterance if a replacement fails before its first pose', async () => {
    const { first, speaking, connect, sample } = await startSpeech()
    const load = vi.spyOn(first.context.audioWorklet, 'addModule')
    first.dispatchEvent(new Event('processorerror'))
    await expect.poll(() => connect.mock.calls.length).toBe(2)
    connect.mock.calls[1][0].dispatchEvent(new Event('processorerror'))
    await nextTick()
    expect(load).toHaveBeenCalledOnce()
    expect(sample()).toBeUndefined()

    speaking.value = false
    speaking.value = true
    await expect.poll(() => sample()?.open).toBeGreaterThan(0.01)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('retries a failed replacement when the next utterance starts', async () => {
    const { first, speaking, errors, expectRecovery } = await startSpeech()
    const load = vi.spyOn(first.context.audioWorklet, 'addModule').mockRejectedValueOnce(new Error('Temporary load failure'))
    first.dispatchEvent(new Event('error'))
    await expect.poll(() => errors.mock.calls.length).toBe(1)
    expect(load).toHaveBeenCalledOnce()

    speaking.value = false
    speaking.value = true
    await expectRecovery()
    expect(load).toHaveBeenCalledTimes(2)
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
