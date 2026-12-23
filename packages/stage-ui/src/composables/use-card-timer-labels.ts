import { differenceInCalendarDays, intlFormat, isSameYear } from 'date-fns'
import { useI18n } from 'vue-i18n'

/**
 * Words for the next time of a card timer, in the language of the app, as "Tomorrow 1:00 AM". The lists of timers in the
 * chat and in Settings say times the same way. How a timer comes again is in the words of its card.
 *
 * @example
 * const { whenOf } = useCardTimerLabels()
 * whenOf(new Date(2026, 11, 18, 1).getTime(), new Date(2026, 11, 17, 9).getTime())
 * // => 'Tomorrow 1:00 AM'
 */
export function useCardTimerLabels() {
  const { t, locale } = useI18n()

  // The language of the app picks a 12 or 24 hour clock and its short form, for example "1:00 AM" or "01:00".
  const clock = (at: number) => intlFormat(at, { timeStyle: 'short' }, { locale: locale.value })
  const weekday = (at: number) => intlFormat(at, { weekday: 'short' }, { locale: locale.value })

  /** A time near `now` by its day: yesterday, today, tomorrow, the day after, a day of this week, or a date. */
  function whenOf(at: number, now = Date.now()): string {
    const days = differenceInCalendarDays(at, now)
    const time = clock(at)
    if (days === -1)
      return t('stage.chat.timers.when.yesterday', { time })
    if (days === 0)
      return t('stage.chat.timers.when.today', { time })
    if (days === 1)
      return t('stage.chat.timers.when.tomorrow', { time })
    if (days === 2)
      return t('stage.chat.timers.when.in-two-days', { day: weekday(at), time })
    if (days > 2 && days < 7)
      return t('stage.chat.timers.when.day', { day: weekday(at), time })
    // A date in another year names its year, so two reminders a year apart read apart.
    const year = isSameYear(at, now) ? {} : { year: 'numeric' as const }
    return t('stage.chat.timers.when.day', { day: intlFormat(at, { month: 'short', day: 'numeric', ...year }, { locale: locale.value }), time })
  }

  return { whenOf }
}
