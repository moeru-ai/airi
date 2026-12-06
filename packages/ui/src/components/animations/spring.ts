/**
 * Samples a damped spring into a CSS `linear()` easing. The spring uses the
 * SwiftUI / anime.js model: a perceived duration and a bounce from 0 (critically
 * damped, no overshoot) to 1. The returned duration runs until the spring rests,
 * so it is longer than `perceivedMs`.
 *
 * @example
 * springEasing(0.45, 520)
 * // => { easing: 'linear(0.0000, ..., 1.0000)', duration: 1300 }
 */
export function springEasing(bounce: number, perceivedMs: number): { easing: string, duration: number } {
  const clampedBounce = Math.min(0.95, Math.max(0, bounce))
  const zeta = 1 - clampedBounce
  const omega = (2 * Math.PI) / (perceivedMs / 1000)

  const position = (seconds: number) => {
    if (zeta >= 0.9999) {
      // Critically damped spring: smooth settle with zero overshoot.
      return 1 - Math.exp(-omega * seconds) * (1 + omega * seconds)
    }
    const damped = omega * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * omega * seconds)
      * (Math.cos(damped * seconds) + (zeta * omega / damped) * Math.sin(damped * seconds))
  }

  // The spring rests once it stays within 0.0005 of its target for 200ms, in steps of 20ms.
  let seconds = 0
  let restSteps = 0
  for (let time = 0; restSteps <= 10 && time < 5; time += 0.02) {
    restSteps = Math.abs(1 - position(time)) < 0.0005 ? restSteps + 1 : 0
    seconds = time
  }

  const samples = Array.from({ length: 61 }, (_, index) => index === 60 ? 1 : position(seconds * index / 60))
  return {
    easing: `linear(${samples.map(sample => sample.toFixed(4)).join(', ')})`,
    duration: Math.round(seconds * 1000),
  }
}
