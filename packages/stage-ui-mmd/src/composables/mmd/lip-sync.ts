import type { Frame } from '@proj-airi/model-driver-lipsync'

import type { MorphController } from './morph'

import { VowelBlend } from '@proj-airi/model-driver-lipsync'

import { VOWEL_SLOTS } from '../../constants/morphs'

/** Restore the base before VMD and emotions advance, then apply the speech layer. */
export class MMDLipSync {
  private readonly blend = new VowelBlend()
  private readonly base = VOWEL_SLOTS.map(() => 0)
  private owner?: MorphController

  // VMD can skip a morph for several frames. Never let last frame's speech become its base.
  restoreBase() {
    if (!this.owner)
      return

    for (let i = 0; i < VOWEL_SLOTS.length; i++)
      this.owner.set(VOWEL_SLOTS[i], this.base[i])
    this.owner = undefined
  }

  clear() {
    this.restoreBase()
    this.blend.clear()
  }

  update(morphs: MorphController | undefined, vowels: Frame['vowels'] | undefined, deltaSeconds: number) {
    if (!morphs)
      return
    const weights = this.blend.update(vowels, deltaSeconds)
    if (!weights)
      return

    // Two slots can share one morph. Read all base weights before the first write.
    this.owner = morphs
    for (let i = 0; i < VOWEL_SLOTS.length; i++)
      this.base[i] = morphs.get(VOWEL_SLOTS[i])

    const strength = this.blend.strength
    for (let i = 0; i < VOWEL_SLOTS.length; i++)
      morphs.set(VOWEL_SLOTS[i], this.base[i] * (1 - strength) + weights[i] * strength)
  }
}
