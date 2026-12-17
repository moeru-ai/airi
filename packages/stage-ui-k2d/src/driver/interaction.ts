// Adapted from the live2d-skill page director. See LICENSE.txt.

import type { LimbDrive, StageParameters } from '../runtime/parameters'
import type { K2DSettings } from '../runtime/settings'

import { clamp } from '../assets/js/head3d-k2d'

export interface Point {
  x: number
  y: number
}

export interface Face extends Point {
  chin: Point
  radius: number
}

type Pose = ReturnType<StageParameters['sample']>

export function locateTouch(point: Point, face: Face) {
  const dx = point.x - face.x
  const dy = point.y - face.y
  const ax = face.chin.x - face.x
  const ay = face.chin.y - face.y
  const length = Math.max(1, Math.hypot(ax, ay))
  const across = (dx * ay - dy * ax) / length
  const down = (dx * ax + dy * ay) / length
  const side = across < 0 ? -1 : 1
  if (down > length || Math.abs(across) > face.radius * 1.3)
    return { zone: 'shoulder', side } as const
  if (down < -0.3 * length)
    return { zone: 'pat', side } as const
  return { zone: 'cheek', side } as const
}

type Reaction = ReturnType<typeof locateTouch>

function eyelid(seconds: number) {
  if (seconds <= 0 || seconds >= 0.315)
    return 1
  if (seconds < 0.085)
    return 1 - (seconds / 0.085) ** 1.45
  return (Math.max(0, seconds - 0.16) / 0.155) ** 0.78
}

class Blink {
  private phase = -2.8
  private second = false
  private seed = 42

  private random() {
    this.seed = (1664525 * this.seed + 1013904223) >>> 0
    return this.seed / 4294967296
  }

  apply(dt: number, pose: Pose, frequency: number) {
    if (!frequency) {
      this.phase = -2.8
      return
    }
    this.phase += this.phase < 0 && !this.second ? dt * frequency : dt
    if (this.phase >= 0.34) {
      const double = !this.second && this.random() < 0.25
      this.second = double
      this.phase -= 0.34 + (double ? 0.16 : 2.4 + this.random() * 1.9)
    }
    pose.eyeL *= eyelid(this.phase)
    pose.eyeR *= eyelid(this.phase - 0.008)
  }
}

class Spring {
  position = 0
  velocity = 0

  step(target: number, frequency: number, damping: number, dt: number) {
    const steps = Math.max(1, Math.ceil(dt * 120))
    const h = dt / steps
    const omega = 2 * Math.PI * frequency
    for (let i = 0; i < steps; i++) {
      this.velocity += (omega ** 2 * (target - this.position) - 2 * damping * omega * this.velocity) * h
      this.position += this.velocity * h
    }
    return this.position
  }

  follow(target: number | undefined, dt: number) {
    if (dt === 0) {
      this.velocity = 0
      return 0
    }
    const before = this.position
    if (target !== undefined) {
      this.position = target
      this.velocity = 0
    }
    else {
      this.step(0, 1.8, 0.76, dt)
      if (Math.abs(this.position) < 0.01 && Math.abs(this.velocity) < 0.1)
        this.position = this.velocity = 0
    }
    return clamp(this.position - before, -1600 * dt, 1600 * dt)
  }
}

/** Only the scene advances this state. Pointer events update targets between frames. */
export class StageInteraction {
  cursor?: Point
  drag?: Point
  touch?: Reaction
  private readonly blink = new Blink()
  private readonly headX = new Spring()
  private readonly headY = new Spring()
  private readonly body = new Spring()
  private readonly offsetX = new Spring()
  private readonly offsetY = new Spring()
  private gazeX = 0
  private gazeY = 0
  private previousYaw = 0
  private gestureTime = 0
  private gesture?: Reaction

  get offset() {
    return { x: this.offsetX.position, y: this.offsetY.position }
  }

  cancel() {
    this.cursor = this.drag = this.touch = undefined
  }

  sample(dt: number, face: Face, pose: Pose, settings?: K2DSettings) {
    const beforeX = this.offsetX.position
    const beforeY = this.offsetY.position
    const dx = this.offsetX.follow(this.drag?.x, dt)
    const dy = this.offsetY.follow(this.drag?.y, dt)
    const targetX = this.cursor ? Math.tanh((this.cursor.x - face.x - (this.offsetX.position - beforeX)) / (face.radius * 3)) : 0
    const targetY = this.cursor ? Math.tanh((this.cursor.y - face.y - (this.offsetY.position - beforeY)) / (face.radius * 2.5)) : 0
    const gain = 1 - Math.exp(-26 * dt)
    this.gazeX += (targetX - this.gazeX) * gain
    this.gazeY += (targetY - this.gazeY) * gain
    const turn = this.headX.step(targetX, 2.1, 0.87, dt)
    const tilt = this.headY.step(targetY, 2.1, 0.87, dt)
    const body = this.body.step(targetX, 1.1, 0.9, dt)
    this.blink.apply(dt, pose, settings?.blink ?? 1)
    pose.gazeX = clamp(pose.gazeX + this.gazeX * 0.78 * (settings?.gaze ?? 1), -1, 1)
    pose.gazeY = clamp(pose.gazeY + this.gazeY * 0.72 * (settings?.gaze ?? 1), -1, 1)
    pose.yaw = clamp(pose.yaw + turn * 23 * (settings?.head ?? 1), -30, 30)
    pose.pitch = clamp(pose.pitch - tilt * 16 * (settings?.head ?? 1), -25, 25)
    pose.roll = clamp(pose.roll + turn * 3.5 * (settings?.head ?? 1), -25, 25)
    pose.bodyX = clamp(pose.bodyX + body * 0.62 * (settings?.body ?? 1), -1, 1)

    const reaction = dt > 0 ? this.touch : undefined
    if (reaction) {
      this.gesture = reaction
      this.touch = undefined
      this.gestureTime = 0
    }
    this.gestureTime += dt
    const pat = this.gesture?.zone === 'pat'
    const progress = this.gestureTime / (pat ? 1.3 : 0.8)
    const weight = this.gesture && progress < 1 ? Math.sin(progress * Math.PI) : 0
    const speed = dt > 0 ? dx / dt : 0
    const drive: LimbDrive = {
      active: true,
      breathRaw: 0.5,
      dragNormX: clamp(speed / 1000, -1, 1),
      velYaw: dt > 0 ? clamp((pose.yaw - this.previousYaw) / dt, -180, 180) : 0,
      bodyX: pose.bodyX * 10,
      bodyZ: pose.roll * 0.35,
      headTilt: pose.roll * 0.5,
      mouthOpen: pose.mouthOpen,
      handLX: weight * (pat ? -0.15 : 0.12),
      handLY: weight * (this.gesture?.side === 1 ? 0.26 : 0.1),
      handRX: weight * (pat ? 0.15 : -0.12),
      handRY: weight * (this.gesture?.side === -1 ? 0.26 : 0.1),
      isJelly: false,
      jellySqVel: 0,
      jellyBend: 0,
      tapW: pat ? 0 : weight,
      patW: pat ? weight : 0,
      tapSide: this.gesture?.side ?? 1,
      outYaw: pose.yaw,
    }
    this.previousYaw = pose.yaw
    return { dx, dy, reaction, drive, pointerActive: !!this.cursor || !!this.drag }
  }
}
