import { MOVE_DURATION } from './use-list-reorder-motion'

/**
 * How fast a part settles, per second. A critically damped spring leaves (1 + ωt)e^(−ωt) of a step, which is 1% at
 * ωt ≈ 6.64, so a step settles within the time of a list move.
 */
export const SETTLE_STIFFNESS = 6.64 / (MOVE_DURATION / 1000)

/** Half a pixel, one device pixel on a 2x screen. A part that is closer to its place and moves less is at rest. */
export const REST_DISTANCE = 0.5

export interface SettlingValue {
  position: number
  velocity: number
}

/** Moves a value toward its target for `dt` seconds, on the exact path of the critically damped spring. */
export function stepSettle(value: SettlingValue, target: number, dt: number): SettlingValue {
  const offset = value.position - target
  const drift = value.velocity + SETTLE_STIFFNESS * offset
  const decay = Math.exp(-SETTLE_STIFFNESS * dt)
  return {
    position: target + (offset + drift * dt) * decay,
    velocity: (drift - SETTLE_STIFFNESS * (offset + drift * dt)) * decay,
  }
}

/** The share of a step that the spring has covered after `seconds`, from rest. */
function settledShare(seconds: number) {
  const phase = SETTLE_STIFFNESS * seconds
  return 1 - (1 + phase) * Math.exp(-phase)
}

/** One point of the easing for each frame at 120 Hz, so every frame lands on the path of the spring. */
const EASING_POINTS = Math.ceil(MOVE_DURATION / (1000 / 120))

/**
 * The timing of a part that leaves from rest and settles at its place, such as text that flies to its bubble. It
 * starts at zero speed, so the first frame never jumps, and it ends with the list move that starts with it.
 */
export const SETTLE_TIMING: KeyframeAnimationOptions = {
  duration: MOVE_DURATION,
  easing: `linear(${Array.from({ length: EASING_POINTS + 1 }, (_, index) => {
    const end = settledShare(MOVE_DURATION / 1000)
    return (settledShare(MOVE_DURATION / 1000 * index / EASING_POINTS) / end).toFixed(4)
  }).join(', ')})`,
}
