import { millisecondsInMinute } from 'date-fns/constants'

/**
 * The longest time between two reads of the clock while a timer waits. A reminder is right to the minute, and a timer
 * that the clock reads later than this after its time was missed.
 */
const CLOCK_CHECK_MS = millisecondsInMinute

/**
 * Fires each timer at its time, by key. A timer counts only the time that the device is awake, and a delay past 24.8
 * days overflows. So each timer reads the clock at least once a minute and again before it fires: it fires within a
 * minute of its time, and never before its time after the clock goes back.
 *
 * `fire` learns whether the timer was missed: the clock read it more than one read after its time, because the app did
 * not run or the device slept then. Arming a key again replaces its timer, and `dispose` stops every timer.
 */
export class CardTimerClock {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  arm(key: string, at: number, fire: (missed: boolean) => void) {
    this.disarm(key)
    const check = () => {
      const left = at - Date.now()
      if (left > 0) {
        this.timers.set(key, setTimeout(check, Math.min(left, CLOCK_CHECK_MS)))
        return
      }
      this.timers.delete(key)
      fire(-left > CLOCK_CHECK_MS)
    }
    check()
  }

  disarm(key: string) {
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
  }

  dispose() {
    for (const timer of this.timers.values())
      clearTimeout(timer)
    this.timers.clear()
  }
}
