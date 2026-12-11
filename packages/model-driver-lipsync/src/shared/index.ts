import type { Frame } from 'pyoko-web/core'

import { createFrame, Profile } from 'pyoko-web/core'

export const vowels = ['a', 'i', 'u', 'e', 'o'] as const
export type Vowel = typeof vowels[number]
export type VowelWeights = Record<Vowel, number>

/** Time for speech to return control of the mouth to the renderer. */
export const mouthReleaseSeconds = 0.2

export interface Live2DMouth {
  /** Mouth opening between 0 and 1. */
  mouthOpen: number
  /** Mouth form between -1 and 1. */
  mouthForm: number
}

const silence = createFrame()
const neutralVowelWeights: Readonly<VowelWeights> = { a: 0, i: 0, u: 0, e: 0, o: 0 }
// The VRM 0 profile names its mouth outputs after the five canonical vowels.
const vowelProfile = Profile.vrm0({ tracks: 'mouth' })
const live2dProfile = Profile.live2d({ tracks: 'mouth' })

export function createVowelWeights(): VowelWeights {
  return { ...neutralVowelWeights }
}

/** A missing analyzer frame clears stale weights from the renderer's buffer. */
export function projectVowels(frame: Frame | undefined, weights: VowelWeights): void {
  if (!frame) {
    Object.assign(weights, neutralVowelWeights)
    return
  }

  vowelProfile.map(frame, weights)
}

/** Tests for voiced or closed-mouth speech before a renderer takes ownership. */
export function hasSpeechSignal(frame: Frame) {
  return frame.voice > 0.01 || frame.closure > 0.01 || frame.vowels.some(weight => weight > 0.01)
}

/** Smooths the worklet targets on the renderer clock, including repeated port snapshots. */
export function smoothMouthWeight(current: number, target: number, deltaSeconds: number, timeConstantSeconds = 0.015) {
  const stepSeconds = Math.min(Math.max(deltaSeconds, 0), 0.1)
  return current + (target - current) * -Math.expm1(-stepSeconds / timeConstantSeconds)
}

/** Interpolates a speech release with zero slope at both ends. */
export function mouthReleaseBlend(remainingSeconds: number) {
  const progress = Math.max(0, Math.min(1, 1 - remainingSeconds / mouthReleaseSeconds))
  return progress * progress * (3 - 2 * progress)
}

/** Tracks speech ownership and smoothed AEIOU weights for a single renderer. */
export class VowelBlend {
  readonly weights = createVowelWeights()
  private readonly targets = createVowelWeights()
  private remainingSeconds = 0

  clear() {
    this.remainingSeconds = 0
    Object.assign(this.weights, neutralVowelWeights)
  }

  /** Returns the weight of speech over the base pose. Zero releases all visemes. */
  update(speaking: boolean, frame: Frame | undefined, deltaSeconds: number): number {
    if (!speaking) {
      this.remainingSeconds = Math.max(0, this.remainingSeconds - Math.max(deltaSeconds, 0))
      if (this.remainingSeconds === 0)
        this.clear()
      return 1 - mouthReleaseBlend(this.remainingSeconds)
    }

    if (this.remainingSeconds === 0 && (!frame || !hasSpeechSignal(frame)))
      return 0

    // If speech returns during release, start at the weight from the previous frame.
    const previousStrength = 1 - mouthReleaseBlend(this.remainingSeconds)
    this.remainingSeconds = mouthReleaseSeconds
    projectVowels(frame, this.targets)
    for (const vowel of vowels)
      this.weights[vowel] = smoothMouthWeight(this.weights[vowel] * previousStrength, this.targets[vowel], deltaSeconds)
    return 1
  }
}

/** Each call updates the same result. Copy the values to keep a frame snapshot. */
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
