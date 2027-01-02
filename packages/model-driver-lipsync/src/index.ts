import type { Frame } from 'pyoko-web'

export type { Frame } from 'pyoko-web'

/** Sample once per render frame. An absent pose returns the mouth to the model's animation. */
export type LipSync = () => Frame | undefined

/** Time for speech to return control of the mouth to the renderer. */
export const mouthReleaseSeconds = 0.2

/** Speech fades with zero slope at both ends of the handoff. */
export function mouthReleaseStrength(remainingSeconds: number) {
  const t = remainingSeconds / mouthReleaseSeconds
  return t * t * (3 - 2 * t)
}

/** The input already contains smoothed vowel weights. Only the return to the base pose uses the render clock. */
export class VowelBlend {
  private remainingSeconds = 0
  private vowels: Frame['vowels'] | undefined

  clear() {
    this.remainingSeconds = 0
    this.vowels = undefined
  }

  /** A zero tuple holds a speech closure. Only a missing tuple starts the release. */
  update(vowels: Frame['vowels'] | undefined, deltaSeconds: number) {
    if (vowels) {
      this.vowels = vowels
      this.remainingSeconds = mouthReleaseSeconds
    }
    else {
      this.remainingSeconds = Math.max(0, this.remainingSeconds - Math.max(0, deltaSeconds))
      if (!this.remainingSeconds)
        this.vowels = undefined
    }
    return this.vowels
  }

  get strength() {
    return mouthReleaseStrength(this.remainingSeconds)
  }
}
