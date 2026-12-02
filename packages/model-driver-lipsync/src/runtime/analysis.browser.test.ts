import { describe, expect, it, vi } from 'vitest'

import { createLive2DLipSync } from '../live2d'
import { createVowelWeights, projectVowels } from '../shared'
import { createLipSyncAnalyzer } from './index'

describe('the Pyoko AudioWorklet', () => {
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

      const weights = createVowelWeights()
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
