import { clamp, lerp, sstep } from '../assets/js/head3d-k2d'

// Offsets use the rig's own angles and normalized channels. Lid closure multiplies the current eye opening.
const neutral = {
  yaw: 0,
  pitch: 0,
  roll: 0,
  bodyX: 0,
  gazeX: 0,
  gazeY: 0,
  lid: 0,
  eyeSmile: 0,
  browY: 0,
  browAngle: 0,
  browForm: 0,
  browShow: 0,
  irisSize: 0,
  cheek: 0,
  mouthForm: 0,
  mouthOpen: 0,
}

type Pose = typeof neutral
const channels = Object.keys(neutral) as (keyof Pose)[]
const poses = {
  neutral,
  happy: { eyeSmile: 0.85, lid: 0.16, browY: 0.28, browForm: 0.3, mouthForm: 0.8, pitch: 3 },
  sad: { browAngle: -0.85, browY: 0.12, lid: 0.32, pitch: -6, gazeY: 0.2, mouthForm: -0.7 },
  angry: { browY: -0.45, browAngle: 0.95, browShow: 0.75, lid: 0.14, pitch: -3, mouthForm: -0.65 },
  surprised: { browY: 0.88, irisSize: -0.5, pitch: 6, mouthOpen: 0.45 },
  shy: { cheek: 0.8, gazeX: -0.58, gazeY: 0.4, pitch: -5, roll: 4, lid: 0.17, browAngle: -0.35, eyeSmile: 0.4 },
  excited: { eyeSmile: 1, lid: 0.28, browY: 0.6, pitch: 6, roll: -4, bodyX: 0.16, mouthForm: 1 },
  sleepy: { lid: 0.63, pitch: -7, roll: 3, browY: -0.18, gazeY: 0.2 },
  think: { yaw: -4, gazeX: 0.45, gazeY: -0.4, browAngle: -0.25, lid: 0.18 },
  question: { roll: 9, browY: 0.52, browAngle: -0.38, gazeX: 0.15 },
  curious: { yaw: 6, roll: -5, pitch: 2, gazeX: -0.2, browY: 0.3, eyeSmile: 0.18 },
} satisfies Record<string, Partial<Pose>>

/** Local expressions and the stage's awkward cue. */
export type K2DEmotion = keyof typeof poses | 'awkward'

const attackSeconds = 0.15
const releaseSeconds = 0.35

/** A cue replaces the last one at its visible pose. Only rendered frames advance the envelope. */
export class EmotionDriver {
  private readonly value = { ...neutral }
  private readonly from = { ...neutral }
  private target: Partial<Pose> = neutral
  private strength = 0
  private ageSeconds = 0
  private holdSeconds = 0
  private active = false

  /** The optional duration controls the hold between attack and release. */
  setEmotion(name: K2DEmotion, intensity = 1, durationMs = 1500) {
    if (name === 'awkward')
      name = 'shy'
    if (!Object.hasOwn(poses, name) || !Number.isFinite(intensity) || !Number.isFinite(durationMs))
      return
    this.strength = clamp(intensity, 0, 1)
    this.target = this.strength === 0 ? neutral : poses[name]
    this.holdSeconds = Math.max(0, durationMs) / 1000
    this.ageSeconds = 0
    this.active = true
    Object.assign(this.from, this.value)
  }

  /** The returned pose belongs to the driver and changes on the next sample. */
  sample(deltaSeconds: number, speaking: boolean): Readonly<Pose> {
    if (!this.active)
      return this.value

    this.ageSeconds += deltaSeconds
    const age = this.ageSeconds
    const releasing = this.target === neutral
    const end = releasing ? 0 : attackSeconds + this.holdSeconds
    const attack = releasing ? 0 : sstep(0, attackSeconds, age)
    const remaining = 1 - sstep(end, end + releaseSeconds, age)
    if (remaining === 0) {
      this.active = false
      return Object.assign(this.value, neutral)
    }
    for (const key of channels) {
      const target = (this.target[key] ?? 0) * this.strength
      this.value[key] = lerp(this.from[key], target, attack) * remaining
    }
    // A gasp ends early. Speech also consumes it so it cannot reappear between clips.
    if (this.target === poses.surprised) {
      this.value.mouthOpen *= 1 - sstep(attackSeconds, 0.5, age)
      if (speaking)
        this.target = { ...this.target, mouthOpen: 0 }
    }
    if (speaking) {
      this.value.mouthOpen = 0
      this.from.mouthOpen = 0
    }
    return this.value
  }
}
