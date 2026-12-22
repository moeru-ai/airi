import { SkinnedMesh } from 'three'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'

import { useMMDLipSync } from './lip-sync'
import { createMorphController } from './morph'

describe('mmd lip sync', () => {
  it('only covers vowel morphs during speech and release', async () => {
    expect(globalThis.crossOriginIsolated).toBe(false)
    const context = new AudioContext()
    await context.resume()
    const source = context.createOscillator()
    source.frequency.value = 600
    source.start()

    const scope = effectScope()
    const speechActive = shallowRef(false)
    const connect = vi.fn((node: AudioNode) => {
      source.connect(node)
      return () => source.disconnect(node)
    })
    const { restoreBase, update } = scope.run(() => useMMDLipSync(shallowRef(context), shallowRef(connect), speechActive))!
    const mesh = new SkinnedMesh()
    mesh.morphTargetDictionary = { あ: 0, い: 1, う: 2, え: 3, お: 4 }
    mesh.morphTargetInfluences = [0.8, 0, 0, 0, 0]
    const morphs = createMorphController(mesh)
    morphs.override('vowelI', 'あ')
    const setMorph = vi.spyOn(morphs, 'set')

    try {
      await expect.poll(() => connect.mock.calls.length).toBe(1)
      const node = connect.mock.calls[0][0]
      if (!(node instanceof AudioWorkletNode))
        throw new TypeError('Expected an AudioWorkletNode')
      const postMessage = vi.spyOn(node.port, 'postMessage')

      update(morphs, 0.016)
      expect(setMorph).not.toHaveBeenCalled()
      expect(postMessage).not.toHaveBeenCalledWith({ kind: 'snapshot' })

      speechActive.value = true
      await expect.poll(() => {
        restoreBase()
        update(morphs, 0.016)
        return morphs.get('vowelA')
      }).not.toBe(0.8)
      const speechWeight = morphs.get('vowelA')
      expect(postMessage).toHaveBeenCalledWith({ kind: 'snapshot' })
      postMessage.mockClear()

      speechActive.value = false
      restoreBase()
      expect(morphs.get('vowelA')).toBe(0.8)
      morphs.set('vowelA', 0.6)
      update(morphs, 0.1)
      expect(morphs.get('vowelA')).toBeCloseTo((speechWeight + 0.6) / 2)

      restoreBase()
      morphs.set('vowelA', 0.7)
      setMorph.mockClear()
      update(morphs, 0.1)
      update(morphs, 0.016)
      expect(morphs.get('vowelA')).toBe(0.7)
      expect(setMorph).not.toHaveBeenCalled()
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'reset' }))
    }
    finally {
      scope.stop()
      await context.close()
    }
  })
})
