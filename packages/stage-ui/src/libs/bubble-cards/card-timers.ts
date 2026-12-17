import type { CardWakeRepeat } from './script'

import { addDays, addMinutes, differenceInCalendarDays, getDate, getDay } from 'date-fns'
import { millisecondsInMinute } from 'date-fns/constants'

/**
 * The longest time between two reads of the clock while a timer waits. A reminder is right to the minute, and a timer
 * that the clock reads later than this after its time was missed.
 */
const CLOCK_CHECK_MS = millisecondsInMinute

type CalendarRepeat = Exclude<CardWakeRepeat, { minutes: number }>

/** Whether a repeat on the calendar comes on the day of `date`, in local time. */
function comesOn(repeat: CalendarRepeat, date: Date) {
  return 'days' in repeat ? repeat.days.includes(getDay(date)) : repeat.dates.includes(getDate(date))
}

/**
 * The first time of a timer: `at`, or for a repeat on the calendar, the first day that it names at the clock time of
 * `at`. A date that a month does not have, for example the 31st in April, does not come in that month.
 *
 * @example
 * firstTimeOf(new Date(2026, 11, 19, 6).getTime(), { days: [1, 2, 3, 4, 5] }) // a Saturday
 * // => the time of Monday, December 21, 06:00
 */
export function firstTimeOf(at: number, repeat?: CardWakeRepeat): number {
  if (!repeat || 'minutes' in repeat)
    return at
  let first = new Date(at)
  while (!comesOn(repeat, first))
    first = addDays(first, 1)
  return first.getTime()
}

/**
 * The next time of a repeating timer after `now`. Days keep the clock time of the first time across a change of
 * daylight saving time, and minutes count the time that passes.
 *
 * @example
 * nextTimeOf(new Date(2026, 11, 18, 6).getTime(), { days: [0, 1, 2, 3, 4, 5, 6] }, new Date(2026, 11, 18, 6).getTime())
 * // => the time of December 19, 06:00
 */
export function nextTimeOf(at: number, repeat: CardWakeRepeat, now: number): number {
  if ('minutes' in repeat) {
    const steps = Math.floor((now - at) / (repeat.minutes * millisecondsInMinute)) + 1
    return addMinutes(at, Math.max(1, steps) * repeat.minutes).getTime()
  }
  // The clock time of the first time, on the day of `now`, and then the next day that the repeat names.
  let next = addDays(at, Math.max(0, differenceInCalendarDays(now, at)))
  while (next.getTime() <= now || !comesOn(repeat, next))
    next = addDays(next, 1)
  return next.getTime()
}

/**
 * The latest time of a repeating timer at or before `now`, and not before `at`. A timer that missed several times while
 * the app was closed records this one.
 *
 * @example
 * lastTimeOf(new Date(2026, 11, 14, 7, 30).getTime(), { days: [1, 2, 3, 4, 5] }, new Date(2026, 11, 17, 9).getTime())
 * // => the time of December 17, 07:30
 */
export function lastTimeOf(at: number, repeat: CardWakeRepeat, now: number): number {
  if (now <= at)
    return at
  if ('minutes' in repeat)
    return addMinutes(at, Math.floor((now - at) / (repeat.minutes * millisecondsInMinute)) * repeat.minutes).getTime()
  let last = addDays(at, differenceInCalendarDays(now, at))
  while (last.getTime() > now || !comesOn(repeat, last)) {
    last = addDays(last, -1)
    if (last.getTime() < at)
      return at
  }
  return last.getTime()
}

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
