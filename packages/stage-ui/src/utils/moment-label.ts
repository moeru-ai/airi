import { differenceInCalendarDays, intlFormat, intlFormatDistance, isSameYear } from 'date-fns'

/**
 * The time of a past moment, as short as `now` allows. Today has the time alone. The last two days have a day word, and
 * the days before them have a date.
 *
 * @example
 * momentLabel(new Date(2026, 4, 3, 21, 40).getTime(), new Date(2026, 4, 4, 9, 0).getTime(), 'en')
 * // => 'yesterday 09:40 PM'
 */
export function momentLabel(timestamp: number, now: number, locale: string): string {
  const time = intlFormat(timestamp, { hour: '2-digit', minute: '2-digit' }, { locale })
  const daysAgo = differenceInCalendarDays(now, timestamp)
  if (daysAgo === 0)
    return time
  if (daysAgo === 1 || daysAgo === 2)
    return `${intlFormatDistance(timestamp, now, { locale, unit: 'day', numeric: 'auto' })} ${time}`
  const day = intlFormat(timestamp, { year: isSameYear(timestamp, now) ? undefined : 'numeric', month: 'short', day: 'numeric' }, { locale })
  return `${day} ${time}`
}
