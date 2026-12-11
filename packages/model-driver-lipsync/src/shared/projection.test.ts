import { createFrame } from 'pyoko-web/core'
import { describe, expect, it } from 'vitest'

import { createLive2DMouthProjection, neutralVowelWeights, projectVowels, vowels } from './index'

describe('the Pyoko mouth profiles', () => {
  it.each(vowels.map((vowel, index) => ({ vowel, index })))('projects the $vowel vowel to its matching slot', ({ vowel, index }) => {
    const frame = createFrame()
    frame.vowels[index] = 0.4
    const weights = { ...neutralVowelWeights }

    projectVowels(frame, weights)

    expect(weights).toEqual({ ...neutralVowelWeights, [vowel]: 0.5 })
  })

  it('clears the reusable weights when there is no frame', () => {
    const weights = { ...neutralVowelWeights }
    weights.a = 0.5
    weights.e = 0.3

    projectVowels(undefined, weights)

    expect(weights).toEqual(neutralVowelWeights)
  })

  it('uses lip closure to close both the jaw and the vowels', () => {
    const frame = createFrame()
    frame.voice = 0.8
    frame.vowels[0] = 0.6
    const projectMouth = createLive2DMouthProjection()
    const weights = { ...neutralVowelWeights }
    expect(projectMouth(frame).mouthOpen).toBeGreaterThan(0)

    frame.closure = 1
    expect(projectMouth(frame).mouthOpen).toBe(0)
    projectVowels(frame, weights)
    expect(weights).toEqual(neutralVowelWeights)
  })

  it('projects spread and rounded vowels to signed Live2D mouth forms', () => {
    const frame = createFrame()
    const projectMouth = createLive2DMouthProjection()

    frame.vowels[1] = 0.6
    const mouth = projectMouth(frame)
    expect(mouth.mouthForm).toBeCloseTo(0.6)

    frame.vowels[1] = 0
    frame.vowels[2] = 0.4
    expect(projectMouth(frame)).toBe(mouth)
    expect(mouth.mouthForm).toBeCloseTo(-0.4)

    expect(projectMouth(undefined)).toEqual({ mouthOpen: 0, mouthForm: 0 })
  })
})
