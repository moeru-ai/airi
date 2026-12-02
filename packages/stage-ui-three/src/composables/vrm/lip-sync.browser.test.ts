import { VRMExpressionManager } from '@pixiv/three-vrm-core'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'

import { useVRMLipSync } from './lip-sync'

describe('useVRMLipSync', () => {
  it('leaves the mouth alone until lip sync owns it', () => {
    const scope = effectScope()
    const lipSync = scope.run(() => useVRMLipSync(shallowRef(undefined), shallowRef(undefined), shallowRef(false)))!
    const expressionManager = new VRMExpressionManager()
    const setValue = vi.spyOn(expressionManager, 'setValue')

    lipSync.update({ expressionManager })

    expect(setValue).not.toHaveBeenCalled()
    scope.stop()
  })

  it('stops snapshot requests while idle and clears old visemes before speech resumes', async () => {
    expect(globalThis.crossOriginIsolated).toBe(false)
    const context = new AudioContext()
    await context.resume()
    const source = context.createOscillator()
    source.frequency.value = 600
    const mix = context.createGain()
    source.connect(mix)
    source.start()

    const connect = vi.fn((node: AudioNode) => {
      mix.connect(node)
      return () => mix.disconnect(node)
    })
    const connectSpeech = shallowRef(connect)
    const speechActive = shallowRef(true)
    const scope = effectScope()
    const lipSync = scope.run(() => useVRMLipSync(shallowRef(context), connectSpeech, speechActive))!
    const expressionManager = new VRMExpressionManager()
    const setValue = vi.spyOn(expressionManager, 'setValue')

    try {
      await vi.waitFor(() => {
        lipSync.update({ expressionManager })
        expect(lipSync.isLipSyncActive.value).toBe(true)
      }, { timeout: 3000 })
      setValue.mockClear()
      const node = connect.mock.calls[0]?.[0]
      if (!(node instanceof AudioWorkletNode))
        throw new TypeError('Expected a real AudioWorkletNode')
      const postMessage = vi.spyOn(node.port, 'postMessage')

      source.disconnect(mix)
      speechActive.value = false
      for (let frame = 0; frame < 4; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        lipSync.update({ expressionManager })
      }

      expect(lipSync.isLipSyncActive.value).toBe(false)
      expect(setValue).toHaveBeenCalledWith('aa', 0)
      expect(setValue).toHaveBeenCalledWith('ou', 0)
      expect(postMessage).not.toHaveBeenCalledWith({ kind: 'snapshot' })

      speechActive.value = true
      for (let frame = 0; frame < 4; frame++) {
        lipSync.update({ expressionManager })
        expect(lipSync.isLipSyncActive.value).toBe(false)
        await new Promise(resolve => requestAnimationFrame(resolve))
      }

      // Shift frequency on resume so steady CMVN statistics from the first tone do not cancel a monotone sine.
      source.frequency.value = 1200
      source.connect(mix)
      await vi.waitFor(() => {
        lipSync.update({ expressionManager })
        expect(lipSync.isLipSyncActive.value).toBe(true)
      }, { timeout: 3000 })
    }
    finally {
      scope.stop()
      await context.close()
    }
  })

  it('reconnects the playback tap when the connector changes', async () => {
    const context = new AudioContext()
    await context.resume()
    const mix = context.createGain()
    const firstDisconnect = vi.fn()
    const secondDisconnect = vi.fn()
    const first = vi.fn((node: AudioNode) => {
      mix.connect(node)
      return () => {
        mix.disconnect(node)
        firstDisconnect()
      }
    })
    const second = vi.fn((node: AudioNode) => {
      mix.connect(node)
      return () => {
        mix.disconnect(node)
        secondDisconnect()
      }
    })
    const connectSpeech = shallowRef<(node: AudioNode) => () => void>(first)
    const scope = effectScope()
    scope.run(() => useVRMLipSync(shallowRef(context), connectSpeech, shallowRef(true)))

    try {
      await vi.waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(expect.any(AudioWorkletNode)), { timeout: 3000 })
      connectSpeech.value = second
      await vi.waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(expect.any(AudioWorkletNode)), { timeout: 3000 })
      expect(firstDisconnect).toHaveBeenCalledOnce()
      expect(first.mock.calls[0]?.[0]).not.toBe(second.mock.calls[0]?.[0])

      scope.stop()
      expect(secondDisconnect).toHaveBeenCalledOnce()
    }
    finally {
      scope.stop()
      await context.close()
    }
  })

  it('keeps mouth ownership across silent closures while speechActive stays true', async () => {
    const context = new AudioContext()
    await context.resume()
    const source = context.createOscillator()
    source.frequency.value = 600
    const mix = context.createGain()
    source.connect(mix)
    source.start()

    const connectSpeech = shallowRef((node: AudioNode) => {
      mix.connect(node)
      return () => mix.disconnect(node)
    })
    const speechActive = shallowRef(true)
    const scope = effectScope()
    const lipSync = scope.run(() => useVRMLipSync(shallowRef(context), connectSpeech, speechActive))!
    const expressionManager = new VRMExpressionManager()
    const latestWeights = new Map<string, number>()
    vi.spyOn(expressionManager, 'setValue').mockImplementation((name, value) => {
      latestWeights.set(name, value)
    })

    try {
      await vi.waitFor(() => {
        lipSync.update({ expressionManager })
        expect(lipSync.isLipSyncActive.value).toBe(true)
      }, { timeout: 3000 })

      // Keep feeding silence frames through the connected graph, as happens on
      // bilabial closures or brief pauses mid-utterance.
      mix.gain.value = 0
      await vi.waitFor(() => {
        lipSync.update({ expressionManager })
        const peakViseme = Math.max(...['aa', 'ih', 'ou', 'ee', 'oh'].map(name => latestWeights.get(name) ?? 0))
        expect(peakViseme).toBeLessThanOrEqual(0.01)
      }, { timeout: 3000 })

      expect(lipSync.isLipSyncActive.value).toBe(true)

      speechActive.value = false
      lipSync.update({ expressionManager })
      expect(lipSync.isLipSyncActive.value).toBe(false)
    }
    finally {
      scope.stop()
      await context.close()
    }
  })
})
