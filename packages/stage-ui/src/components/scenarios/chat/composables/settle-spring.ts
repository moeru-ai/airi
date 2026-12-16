import { criticalSpringEasing, criticalSpringOmega } from '@proj-airi/ui'

import { MOVE_DURATION } from '../../../../composables/use-list-reorder-motion'

/** How fast a part of the chat settles, per second: a critically damped step settles to 1% within a list move. */
export const SETTLE_OMEGA = criticalSpringOmega(MOVE_DURATION)

/** Half a pixel, one device pixel on a 2x screen. A part that is closer to its place and moves less is at rest. */
export const REST_DISTANCE = 0.5

/**
 * The timing of a part that leaves from rest and settles at its place, such as text that flies to its bubble. It
 * starts at zero speed, so the first frame never jumps, and it ends with the list move that starts with it.
 */
export const SETTLE_TIMING: KeyframeAnimationOptions = {
  duration: MOVE_DURATION,
  easing: criticalSpringEasing(SETTLE_OMEGA, MOVE_DURATION),
}
