import type { Frame } from 'pyoko-web/core'

import { createFrame, Profile } from 'pyoko-web/core'

export const vowels = ['a', 'i', 'u', 'e', 'o'] as const
export type Vowel = typeof vowels[number]
export type VowelWeights = Record<Vowel, number>

export interface Live2DMouth {
  /** Mouth opening between 0 and 1. */
  mouthOpen: number
  /** Mouth form between -1 and 1. */
  mouthForm: number
}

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

/** Project a frame to both Live2D mouth parameters in a reusable result. */
export function createLive2DMouthProjection() {
  const mouth: Live2DMouth = { mouthOpen: 0, mouthForm: 0 }

  function writeParameter(id: string, value: number) {
    if (id === 'ParamMouthOpenY')
      mouth.mouthOpen = value
    else if (id === 'ParamMouthForm')
      mouth.mouthForm = value
  }

  return (frame: Frame | undefined): Live2DMouth => {
    live2dProfile.apply(frame ?? silence, writeParameter)
    return mouth
  }
}
