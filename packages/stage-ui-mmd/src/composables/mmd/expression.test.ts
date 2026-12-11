import { SkinnedMesh } from 'three'
import { describe, expect, it } from 'vitest'

import { Emotion } from '../../constants/emotions'
import { useMMDEmote } from './expression'
import { createMorphController } from './morph'

describe('mmd emotion transitions', () => {
  it('releases outgoing vowel accents across interrupted transitions', () => {
    const mesh = new SkinnedMesh()
    mesh.morphTargetDictionary = { A: 0, I: 1, O: 2 }
    mesh.morphTargetInfluences = [0, 0.7, 0]
    const morphs = createMorphController(mesh)
    const emote = useMMDEmote(morphs)

    emote.setEmotion(Emotion.Happy)
    emote.update(0.4)
    expect(morphs.get('vowelA')).toBeCloseTo(0.2)

    emote.setEmotion(Emotion.Surprise)
    emote.update(0.075)
    expect(morphs.get('vowelA')).toBeCloseTo(0.1)
    expect(morphs.get('vowelO')).toBeCloseTo(0.2)

    emote.setEmotion(Emotion.Neutral)
    emote.update(0.6)
    expect(morphs.get('vowelA')).toBe(0)
    expect(morphs.get('vowelO')).toBe(0)
    expect(morphs.get('vowelI')).toBe(0.7)

    morphs.set('vowelA', 0.5)
    emote.setEmotion(Emotion.Sad)
    emote.update(0.4)
    expect(morphs.get('vowelA')).toBe(0.5)
  })
})
