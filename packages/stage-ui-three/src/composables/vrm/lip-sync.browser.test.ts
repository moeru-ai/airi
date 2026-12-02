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

  it('releases visemes when speech becomes inactive', async () => {
    const context = new AudioContext()
    await context.resume()
    const source = context.createOscillator()
    source.frequency.value = 600
    source.start()

    const connectSpeech = shallowRef((node: AudioNode) => {
      source.connect(node)
      return () => source.disconnect(node)
    })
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

      speechActive.value = false
      lipSync.update({ expressionManager })

      expect(lipSync.isLipSyncActive.value).toBe(false)
      expect(setValue).toHaveBeenCalledWith('aa', 0)
      expect(setValue).toHaveBeenCalledWith('ou', 0)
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
})
