import { createFrame } from 'pyoko-web/core'
import { describe, expect, it } from 'vitest'

import { createVowelWeights, projectMouthOpen, projectVowels, vowels } from './index'

describe('the Pyoko mouth profiles', () => {
  it.each(vowels.map((vowel, index) => ({ vowel, index })))('projects the $vowel vowel to its matching slot', ({ vowel, index }) => {
    const frame = createFrame()
    frame.vowels[index] = 0.4
    const weights = createVowelWeights()

    projectVowels(frame, weights)

    expect(weights).toEqual({ ...createVowelWeights(), [vowel]: 0.5 })
  })

  it('clears the reusable weights when there is no frame', () => {
    const weights = createVowelWeights()
    weights.a = 0.5
    weights.e = 0.3

    projectVowels(undefined, weights)

    expect(weights).toEqual(createVowelWeights())
  })

  it('uses lip closure to close both the jaw and the vowels', () => {
    const frame = createFrame()
    frame.voice = 0.8
    frame.vowels[0] = 0.6
    const mouth: Record<string, number> = {}
    const weights = createVowelWeights()
    expect(projectMouthOpen(frame, mouth)).toBeGreaterThan(0)

    frame.closure = 1
    expect(projectMouthOpen(frame, mouth)).toBe(0)
    projectVowels(frame, weights)
    expect(weights).toEqual(createVowelWeights())
  })
})
