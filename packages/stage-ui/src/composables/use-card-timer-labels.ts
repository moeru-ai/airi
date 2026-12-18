import { addDays, differenceInCalendarDays, startOfWeek } from 'date-fns'
import { useI18n } from 'vue-i18n'

const KEY = 'stage.chat.timers'

/**
 * Words for the next time of a card timer, in the language of the app, as "Tomorrow 01:00". The lists of timers in the
 * chat and in Settings say times the same way. How a timer comes again is in the words of its card.
 *
 * @example
 * const { whenOf } = useCardTimerLabels()
 * whenOf(new Date(2026, 11, 18, 1).getTime(), new Date(2026, 11, 17, 9).getTime())
 * // => 'Tomorrow 01:00'
 */
export function useCardTimerLabels() {
  const { t, locale } = useI18n()

  // The language of the app picks a 12 or 24 hour clock.
  const clock = (at: number) => new Intl.DateTimeFormat(locale.value, { hour: '2-digit', minute: '2-digit' }).format(at)
  // The days of `getDay`, 0 for Sunday, read on a week that starts on Sunday.
  const weekday = (day: number) => new Intl.DateTimeFormat(locale.value, { weekday: 'short' }).format(addDays(startOfWeek(Date.now()), day))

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
    // A date in another year names its year, so two reminders a year apart read apart.
    const year = new Date(at).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' as const } : {}
    return t(`${KEY}.when.day`, { day: new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric', ...year }).format(at), time })
  }

  return { whenOf }
}
