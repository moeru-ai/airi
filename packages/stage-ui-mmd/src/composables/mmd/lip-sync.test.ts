import { SkinnedMesh } from 'three'
import { describe, expect, it } from 'vitest'

import { MMDLipSync } from './lip-sync'
import { createMorphController } from './morph'

function createMesh() {
  const mesh = new SkinnedMesh()
  mesh.morphTargetDictionary = { あ: 0, い: 1, う: 2, え: 3, お: 4 }
  mesh.morphTargetInfluences = [0.8, 0, 0, 0, 0]
  return mesh
}

describe('lip sync for MMD', () => {
  it('applies あいうえお in order and fades speech into the current VMD pose', () => {
    const mesh = createMesh()
    const morphs = createMorphController(mesh)
    const lipSync = new MMDLipSync()
    lipSync.update(morphs, undefined, 0.016)
    expect(morphs.get('vowelA')).toBe(0.8)

    lipSync.update(morphs, [0.25, 0.2, 0.15, 0.1, 0.05], 0.016)
    expect(mesh.morphTargetInfluences).toEqual([0.25, 0.2, 0.15, 0.1, 0.05])
    lipSync.restoreBase()
    expect(morphs.get('vowelA')).toBe(0.8)

    morphs.set('vowelA', 0.6)
    lipSync.update(morphs, undefined, 0.1)
    expect(morphs.get('vowelA')).toBeCloseTo((0.25 + 0.6) / 2)

    lipSync.restoreBase()
    morphs.set('vowelA', 0.7)
    lipSync.update(morphs, undefined, 0.1)
    expect(morphs.get('vowelA')).toBe(0.7)
    expect(morphs.get('vowelO')).toBe(0)
  })

  it('restores the original weight when two slots share a morph and the model unloads', () => {
    const morphs = createMorphController(createMesh())
    morphs.override('vowelI', 'あ')
    const lipSync = new MMDLipSync()
    lipSync.update(morphs, [0.1, 0.4, 0, 0, 0], 0.016)
    expect(morphs.get('vowelA')).toBe(0.4)
    lipSync.clear()
    expect(morphs.get('vowelA')).toBe(0.8)
    lipSync.update(morphs, undefined, 0.016)
    expect(morphs.get('vowelA')).toBe(0.8)
  })
})
