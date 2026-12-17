// Adapted from the live2d-skill stage player. See LICENSE.txt.

import type { K2DModel } from '../format/k2d-bundle'

import { EmotionDriver } from './emotions'

/** A silent frame during playback still owns the mouth. Return undefined only after release. */
export interface K2DSpeechSource {
  sample: (deltaSeconds: number) => { open: number, vowels: Readonly<Record<'I' | 'E' | 'U' | 'O', number>> } | undefined
  reset: () => void
}

/** The arm and body inputs for one rendered frame. */
export interface LimbDrive {
  active: boolean
  breathRaw: number
  dragNormX: number
  velYaw: number
  bodyX: number
  bodyZ: number
  headTilt: number
  mouthOpen: number
  handLX: number
  handLY: number
  handRX: number
  handRY: number
  isJelly: boolean
  jellySqVel: number
  jellyBend: number
  tapW: number
  patW: number
  tapSide: number
  outYaw: number
}

const parameterIds = [
  'ParamAngleX',
  'ParamAngleY',
  'ParamAngleZ',
  'ParamBodyAngleX',
  'ParamEyeLOpen',
  'ParamEyeROpen',
  'ParamEyeLSmile',
  'ParamEyeRSmile',
  'ParamEyeBallX',
  'ParamEyeBallY',
  'ParamBrowLY',
  'ParamBrowRY',
  'ParamBrowLAngle',
  'ParamBrowRAngle',
  'ParamBrowLForm',
  'ParamBrowRForm',
  'ParamCheek',
  'ParamMouthOpenY',
  'ParamMouthForm',
  'ParamI',
  'ParamE',
  'ParamU',
  'ParamO',
  'ParamMouthFunnel',
] as const

/** Parameters consumed by the curve-based K2D1 rig. */
export type ParameterId = typeof parameterIds[number]
const supported = new Set<string>(parameterIds)

function clamp(value: number, min = -1, max = 1) {
  return Math.min(max, Math.max(min, value))
}

/** Convert stage controls to the units and axes of the K2D rig. */
export class StageParameters {
  private values = new Map<string, number>()
  readonly emotion = new EmotionDriver()
  private readonly browShow: number
  private readonly irisSize: number

  constructor(defaults?: K2DModel['params']) {
    // These two channels start at the model's resting pose, even when an expression owns them.
    this.browShow = clamp(defaults?.browShow ?? 0, 0)
    this.irisSize = clamp(defaults?.irisSize ?? 0)
  }

  set(id: string, value: number) {
    if (supported.has(id) && Number.isFinite(value))
      this.values.set(id, value)
  }

  sample(deltaSeconds = 0, speech?: K2DSpeechSource, sensitivity = 1) {
    const read = (id: ParameterId, fallback = 0) => this.values.get(id) ?? fallback
    const frame = speech?.sample(deltaSeconds)
    const pose = this.emotion.sample(deltaSeconds, !!frame)
    const mouthOpen = clamp(frame ? frame.open * sensitivity : read('ParamMouthOpenY') + pose.mouthOpen, 0)
    const i = frame?.vowels.I ?? read('ParamI')
    const e = frame?.vowels.E ?? read('ParamE')
    const u = frame?.vowels.U ?? read('ParamU')
    const o = frame?.vowels.O ?? read('ParamO')
    const funnel = frame ? 0 : read('ParamMouthFunnel')
    const width = i * 0.10 + e * 0.06 - u * 0.14 - o * 0.10 - funnel * 0.12
    return {
      speaking: !!frame,
      yaw: clamp(read('ParamAngleX') * 1.45 + pose.yaw, -30, 30),
      pitch: clamp(read('ParamAngleY') * 1.85 + pose.pitch, -25, 25),
      roll: clamp(read('ParamAngleZ') * 1.15 + pose.roll, -25, 25),
      bodyX: clamp(read('ParamBodyAngleX') / 11 + pose.bodyX),
      eyeL: clamp(read('ParamEyeLOpen', 1) / 0.88, 0) * (1 - pose.lid),
      eyeR: clamp(read('ParamEyeROpen', 1) / 0.88, 0) * (1 - pose.lid),
      eyeSmile: clamp(clamp(((read('ParamEyeLSmile') + read('ParamEyeRSmile')) / 2 - 0.14) / 0.86, 0) + pose.eyeSmile, 0),
      gazeX: clamp(read('ParamEyeBallX') + pose.gazeX),
      gazeY: clamp(-read('ParamEyeBallY') + pose.gazeY),
      browY: clamp((read('ParamBrowLY') + read('ParamBrowRY')) / 2 + pose.browY),
      browAngle: clamp((read('ParamBrowLAngle') + read('ParamBrowRAngle')) / 2 + pose.browAngle),
      browForm: clamp((read('ParamBrowLForm') + read('ParamBrowRForm')) / 2 + pose.browForm),
      browShow: clamp(this.browShow + pose.browShow, 0),
      irisSize: clamp(this.irisSize + pose.irisSize),
      cheek: clamp(read('ParamCheek') + pose.cheek, 0),
      mouthOpen,
      mouthForm: clamp(read('ParamMouthForm') + pose.mouthForm),
      mouthWidth: clamp(1 + width * clamp(mouthOpen * 1.2, 0), 0.80, 1.12),
      mouthRound: clamp((o * 0.45 + u * 0.55 + funnel * 0.55) * clamp(mouthOpen * 1.4, 0), 0),
    }
  }
}
