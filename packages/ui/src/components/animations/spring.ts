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
      return 1 - Math.exp(-omega * seconds) * (1 + omega * seconds)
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
