import type { VRMExpressionManager } from '@pixiv/three-vrm-core'
import type { Frame } from '@proj-airi/model-driver-lipsync'

import { VowelBlend } from '@proj-airi/model-driver-lipsync'

/** VRM expressions for the input vowels A, I, U, E, O, in that order. */
const visemes = ['aa', 'ih', 'ou', 'ee', 'oh'] as const

/** Owns the five mouth expressions during speech and releases them before the emote update. */
export class VRMLipSync {
  private readonly blend = new VowelBlend()
  private owner?: VRMExpressionManager

  get active() {
    return this.owner !== undefined
  }

  clear() {
    if (!this.owner)
      return

    for (const name of visemes)
      this.owner.setValue(name, 0)
    this.owner = undefined
    this.blend.clear()
  }

  update(expressions: VRMExpressionManager | undefined, vowels: Frame['vowels'] | undefined, deltaSeconds: number) {
    if (this.owner !== expressions)
      this.clear()
    if (!expressions)
      return

    const weights = this.blend.update(vowels, deltaSeconds)
    if (!weights) {
      this.clear()
      return
    }

    this.owner = expressions
    const strength = this.blend.strength
    for (let i = 0; i < visemes.length; i++)
      expressions.setValue(visemes[i], weights[i] * strength)
  }
}
