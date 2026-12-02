import type { Frame } from 'pyoko-web/core'

import { createFrame, Profile } from 'pyoko-web/core'

export const vowels = ['a', 'i', 'u', 'e', 'o'] as const
export type Vowel = typeof vowels[number]
export type VowelWeights = Record<Vowel, number>

const silence = createFrame()
// The VRM 0 profile names its mouth outputs after the five canonical vowels.
const vowelProfile = Profile.vrm0({ tracks: 'mouth' })
const live2dProfile = Profile.live2d({ tracks: 'mouth' })

export function createVowelWeights(): VowelWeights {
  return { a: 0, i: 0, u: 0, e: 0, o: 0 }
}

/** Write the five vowel weights into the renderer's reusable buffer. */
export function projectVowels(frame: Frame | undefined, weights: VowelWeights): void {
  vowelProfile.map(frame ?? silence, weights)
}

/** Read the mouth opening from the Live2D mouth profile. */
export function projectMouthOpen(frame: Frame, weights: Record<string, number>): number {
  return live2dProfile.map(frame, weights).ParamMouthOpenY ?? 0
}
