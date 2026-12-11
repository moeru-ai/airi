/**
 * Samples a damped spring into a CSS `linear()` easing. The spring uses the
 * SwiftUI / anime.js model: a perceived duration and a bounce from 0 (critically
 * damped, no overshoot) to 0.95. The returned duration runs until the spring rests,
 * so it is longer than `perceivedMs`.
 *
 * @example
 * springEasing(0.45, 520)
 * // => { easing: 'linear(0.0000, ..., 1.0000)', duration: 1300 }
 */
export function springEasing(bounce: number, perceivedMs: number): { easing: string, duration: number } {
  const clampedBounce = Math.min(0.95, Math.max(0, bounce))
  const safePerceivedMs = Math.max(1, perceivedMs)
  const zeta = 1 - clampedBounce
  const omega = (2 * Math.PI) / (safePerceivedMs / 1000)

  const position = (seconds: number) => {
    if (zeta >= 0.9999) {
      // Critically damped spring: smooth settle with zero overshoot.
      return 1 - criticalSpringRemaining(omega, seconds)
    }
    const damped = omega * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * omega * seconds)
      * (Math.cos(damped * seconds) + (zeta * omega / damped) * Math.sin(damped * seconds))
  }

  // Compute an upper time bound from the exponential decay envelope so high-bounce
  // or long-duration springs always settle before sampling stops.
  const theoreticalSettle = zeta >= 0.9999
    ? 12 / omega
    : Math.log(2000) / (zeta * omega)
  const maxSeconds = Math.max(5, theoreticalSettle * 1.5)
  const step = Math.max(0.01, Math.min(0.02, maxSeconds / 500))
  const requiredRestSteps = Math.max(10, Math.round(0.2 / step))

  let seconds = 0
  let restSteps = 0
  for (let time = 0; restSteps <= requiredRestSteps && time < maxSeconds; time += step) {
    restSteps = Math.abs(1 - position(time)) < 0.0005 ? restSteps + 1 : 0
    seconds = time
  }

  const samples = Array.from({ length: 61 }, (_, index) => index === 60 ? 1 : position(seconds * index / 60))
  return {
    easing: `linear(${samples.map(sample => sample.toFixed(4)).join(', ')})`,
    duration: Math.round(seconds * 1000),
  }
}

/** A value that a spring moves: where it is, and how fast it moves, per second. */
export interface SpringState {
  position: number
  velocity: number
}

/** The share of a step that a critically damped spring with the angular frequency `omega` has left `seconds` after rest. */
function criticalSpringRemaining(omega: number, seconds: number) {
  const phase = omega * seconds
  return (1 + phase) * Math.exp(-phase)
}

/**
 * The angular frequency, per second, of a critically damped spring that leaves `remaining` of a step after
 * `durationMs`. With the default, a step settles to 1% within the duration.
 */
export function criticalSpringOmega(durationMs: number, remaining = 0.01) {
  // (1 + x)e^(-x) falls from 1 to 0 for x > 0, so it meets `remaining` once. Newton's method finds that point from the
  // right of the inflection at x = 1, where the function is convex.
  let phase = 2
  for (let step = 0; step < 32; step++) {
    const error = criticalSpringRemaining(1, phase) - remaining
    phase -= error / (-phase * Math.exp(-phase))
  }
  return phase / (durationMs / 1000)
}

/**
 * Moves a value toward `target` for `seconds`, on the exact path of a critically damped spring with the angular
 * frequency `omega`. Position and velocity stay continuous at any frame rate, and when the target changes on the way.
 */
export function stepCriticalSpring(state: SpringState, target: number, omega: number, seconds: number): SpringState {
  const offset = state.position - target
  const impulse = state.velocity + omega * offset
  const decay = Math.exp(-omega * seconds)
  return {
    position: target + (offset + impulse * seconds) * decay,
    velocity: (state.velocity - omega * impulse * seconds) * decay,
  }
}

/**
 * Samples a critically damped spring that leaves rest into a CSS `linear()` easing that lasts exactly `durationMs`,
 * with one point for each frame at 120 Hz. The easing ends at 1, so the part lands when the duration ends.
 */
export function criticalSpringEasing(omega: number, durationMs: number) {
  const seconds = durationMs / 1000
  const points = Math.ceil(durationMs / (1000 / 120))
  const end = 1 - criticalSpringRemaining(omega, seconds)
  const samples = Array.from({ length: points + 1 }, (_, index) => (1 - criticalSpringRemaining(omega, seconds * index / points)) / end)
  return `linear(${samples.map(sample => sample.toFixed(4)).join(', ')})`
}
