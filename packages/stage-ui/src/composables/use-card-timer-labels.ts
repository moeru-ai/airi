import type { CardWakeRepeat } from '../libs/bubble-cards/script'

import { addDays, differenceInCalendarDays, startOfWeek } from 'date-fns'
import { useI18n } from 'vue-i18n'

const KEY = 'stage.chat.timers'

/**
 * Words for the times of card timers, in the language of the app: a repeat, as "Weekdays at 06:00", and a time, as
 * "Tomorrow 01:00". The question of a card, the list of timers in the chat, and Settings say times the same way.
 *
 * @example
 * const { ruleOf, whenOf } = useCardTimerLabels()
 * ruleOf({ days: [1, 2, 3, 4, 5] }, new Date(2026, 11, 18, 6).getTime())
 * // => 'Weekdays at 06:00'
 */
export function useCardTimerLabels() {
  const { t, locale } = useI18n()

  const clock = (at: number) => new Intl.DateTimeFormat(locale.value, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)
  // The days of `getDay`, 0 for Sunday, read on a week that starts on Sunday.
  const weekday = (day: number) => new Intl.DateTimeFormat(locale.value, { weekday: 'short' }).format(addDays(startOfWeek(Date.now()), day))
  const list = (items: string[]) => new Intl.ListFormat(locale.value, { style: 'narrow', type: 'conjunction' }).format(items)

  /** The repeat of a timer, at the clock time of `at`. */
  function ruleOf(repeat: CardWakeRepeat, at: number): string {
    if ('minutes' in repeat) {
      return repeat.minutes % 60 === 0
        ? t(`${KEY}.rule.hours`, { count: repeat.minutes / 60 }, repeat.minutes / 60)
        : t(`${KEY}.rule.minutes`, { count: repeat.minutes }, repeat.minutes)
    }
    const time = clock(at)
    if ('dates' in repeat)
      return t(`${KEY}.rule.dates`, { dates: list(repeat.dates.map(String)), time })
    const days = repeat.days.join()
    if (days === '0,1,2,3,4,5,6')
      return t(`${KEY}.rule.daily`, { time })
    if (days === '1,2,3,4,5')
      return t(`${KEY}.rule.weekdays`, { time })
    if (days === '0,6')
      return t(`${KEY}.rule.weekends`, { time })
    return t(`${KEY}.rule.days`, { days: list(repeat.days.map(weekday)), time })
  }

  /** A time near `now` by its day: yesterday, today, tomorrow, the day after, a day of this week, or a date. */
  function whenOf(at: number, now = Date.now()): string {
    const days = differenceInCalendarDays(at, now)
    const time = clock(at)
    if (days === -1)
      return t(`${KEY}.when.yesterday`, { time })
    if (days === 0)
      return t(`${KEY}.when.today`, { time })
    if (days === 1)
      return t(`${KEY}.when.tomorrow`, { time })
    if (days === 2)
      return t(`${KEY}.when.in-two-days`, { day: weekday(new Date(at).getDay()), time })
    if (days > 2 && days < 7)
      return t(`${KEY}.when.day`, { day: weekday(new Date(at).getDay()), time })
    return t(`${KEY}.when.day`, { day: new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' }).format(at), time })
  }

  return { ruleOf, whenOf }
}
