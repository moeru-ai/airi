import type { CardTimerView } from '../../../stores/chat/card-runtime'

/**
 * Whether a timer of a list repeats: the owner allowed it to come again, or its card gave words for when it comes. The
 * lists put such a timer in the group that repeats, and the edit page of a recipe lists only these.
 */
export function timerRepeats(timer: CardTimerView) {
  return Boolean(timer.repeats || timer.every)
}
