import { describe, expect, it, vi } from 'vitest'

import { createLive2DLipSync } from '../live2d'
import { neutralVowelWeights, projectVowels } from '../shared'
import { createLipSyncAnalyzer, observeLipSync } from './index'

describe('the Pyoko AudioWorklet', () => {
  it('waits for audio to resume and detaches the playback tap if onReady throws', async () => {
    const context = new AudioContext()
    await context.suspend()
    const source = context.createGain()
    const disconnect = vi.fn()
    const connect = vi.fn((node: AudioNode) => {
      source.connect(node)
      return () => {
        source.disconnect(node)
        disconnect()
      }
    })
    const failure = new Error('Renderer setup failed')
    const onError = vi.fn()
    const stop = observeLipSync(context, connect, () => {
      throw failure
    }, onError)

    try {
      expect(connect).not.toHaveBeenCalled()
      await context.resume()
      await expect.poll(() => onError.mock.calls).toEqual([[failure]])
      expect(disconnect).toHaveBeenCalledOnce()
      stop()
      expect(disconnect).toHaveBeenCalledOnce()
    }
    finally {
      stop()
      await context.close()
    }
  })

  it('recovers when a reset acknowledgement times out', async () => {
    const context = new AudioContext()
    await context.resume()
    const analyzer = await createLipSyncAnalyzer(context)
    const source = context.createOscillator()
    source.frequency.value = 600
    source.connect(analyzer.node)
    source.start()

    try {
      await expect.poll(() => analyzer.read(0.02)?.tick).toBeGreaterThan(0)

      // Drop one reset in transport to exercise the timeout with a real worklet.
      vi.spyOn(analyzer.node.port, 'postMessage').mockImplementationOnce(() => {})
      analyzer.reset()
      expect(analyzer.read(0.02)).toBeUndefined()
      await expect.poll(() => analyzer.read(0.02)?.tick, { timeout: 4000 }).toBeGreaterThan(0)
    }
    finally {
      await analyzer.dispose()
      await context.close()
    }
  })

  it('reads live audio and clears stale frames without cross-origin isolation', async () => {
    expect(globalThis.crossOriginIsolated).toBe(false)
    const context = new AudioContext()
    await context.suspend()
    const analyzer = await createLipSyncAnalyzer(context)

    try {
      expect(analyzer.read(0)).toBeUndefined()
      await context.resume()

      const source = context.createOscillator()
      source.frequency.value = 600
      const gain = context.createGain()
      source.connect(gain).connect(analyzer.node)
      source.start()

      const weights = { ...neutralVowelWeights }
      await vi.waitFor(() => {
        projectVowels(analyzer.read(0.02), weights)
        expect(Math.max(...Object.values(weights))).toBeGreaterThan(0.01)
      }, { interval: 20, timeout: 3000 })

      gain.gain.value = 0
      await vi.waitFor(() => {
        const frame = analyzer.read(0.02)
        expect(frame?.vowels).toEqual([0, 0, 0, 0, 0])
      }, { interval: 20, timeout: 3000 })

      gain.gain.value = 1
      await vi.waitFor(() => {
        projectVowels(analyzer.read(0.02), weights)
        expect(Math.max(...Object.values(weights))).toBeGreaterThan(0.01)
      }, { interval: 20, timeout: 3000 })

      gain.disconnect(analyzer.node)
      source.stop()
      await vi.waitFor(() => expect(analyzer.read(0.02)).toBeUndefined(), { interval: 20, timeout: 3000 })
    }
    finally {
      await analyzer.dispose()
      await context.close()
    }
    expect(analyzer.read(1)).toBeUndefined()
  })

  it('caps Live2D mouth opening and closes when the source disconnects', async () => {
    const context = new AudioContext()
    await context.resume()
    const lipSync = await createLive2DLipSync(context, { cap: 0.05 })

    try {
      const source = context.createOscillator()
      source.frequency.value = 600
      source.connect(lipSync.node)
      source.start()

      let frameAtMs = 0
      await vi.waitFor(() => {
        frameAtMs += 20
        const mouth = lipSync.getMouth(frameAtMs)
        expect(mouth.mouthOpen).toBeCloseTo(0.05)
        expect(Math.abs(mouth.mouthForm)).toBeGreaterThan(0.01)
      }, { interval: 20, timeout: 3000 })

      source.disconnect(lipSync.node)
      source.stop()
      await vi.waitFor(() => {
        frameAtMs += 20
        expect(lipSync.getMouth(frameAtMs)).toEqual({ mouthOpen: 0, mouthForm: 0 })
      }, { interval: 20, timeout: 3000 })
    }
    finally {
      await lipSync.dispose()
      await context.close()
    }
  })
})
