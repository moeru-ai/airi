import { TZDate } from '@date-fns/tz'

/**
 * The date and the time of a moment, as a card script reads them from `dates.parts`. `month` counts from 1, and
 * `weekday` from 0 for Sunday. `leap` marks a leap month of a lunisolar calendar, for example the lunar calendar.
 */
export interface CardDateParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
  leap?: true
}

/** A time of day on a Gregorian date, as a card script gives it to `dates.at`. */
export interface CardWallTime {
  year: number
  month: number
  day: number
  hour?: number
  minute?: number
  second?: number
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** A format for each calendar and time zone, because a new `Intl.DateTimeFormat` costs much more than a format. */
const calendarFormats = new Map<string, Intl.DateTimeFormat>()

/** A date that a time zone makes. An unknown time zone makes an invalid date, so the card gets an error instead. */
function checked<T extends Date>(date: T, timeZone: string | undefined) {
  if (Number.isNaN(date.getTime()))
    throw new RangeError(`"${timeZone}" is not a time zone, for example "Asia/Tokyo".`)
  return date
}

/**
 * The date and the time of the moment `at` in a time zone and a calendar. QuickJS has no `Intl`, so the host computes
 * them for a card script. Without a time zone, the time zone of the device. Without a calendar, the Gregorian one.
 *
 * @example
 * dateParts(Date.UTC(2026, 8, 26, 4), { timeZone: 'Asia/Shanghai', calendar: 'chinese' })
 * // => { year: 2026, month: 8, day: 16, hour: 12, minute: 0, second: 0, weekday: 6 }
 */
export function dateParts(at: number, options: { timeZone?: string, calendar?: string } = {}): CardDateParts {
  const { timeZone, calendar } = options
  if (!calendar || calendar === 'gregory') {
    const date = checked(timeZone ? new TZDate(at, timeZone) : new Date(at), timeZone)
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(), weekday: date.getDay() }
  }
  // date-fns knows only the Gregorian calendar, so another calendar reads through Intl. The lunar calendar gives the
  // Gregorian year in which its year starts as `relatedYear`, and a leap month as "6bis".
  const key = `${calendar}\n${timeZone ?? ''}`
  let format = calendarFormats.get(key)
  if (!format) {
    format = new Intl.DateTimeFormat(`en-u-ca-${calendar}`, { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23', weekday: 'short' })
    // An unknown calendar falls back to the Gregorian one, so the card gets an error instead of wrong dates.
    if (format.resolvedOptions().calendar !== calendar)
      throw new RangeError(`"${calendar}" is not a calendar, for example "chinese".`)
    calendarFormats.set(key, format)
  }
  const parts = Object.fromEntries(format.formatToParts(at).map(part => [part.type, part.value]))
  const month = parts.month ?? ''
  return {
    year: Number(parts.relatedYear ?? parts.year),
    month: Number.parseInt(month, 10),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS.indexOf(parts.weekday ?? ''),
    ...(month.endsWith('bis') ? { leap: true as const } : {}),
  }
}

/**
 * The moment of a time of day on a Gregorian date in a time zone, in milliseconds since the Unix epoch. Without a time
 * zone, the time zone of the device. A time that a change to summer time skips moves forward, as `Date` moves it.
 *
 * @example
 * atWallTime({ year: 2026, month: 12, day: 18, hour: 8 }, 'Asia/Tokyo')
 * // => 1797548400000
 */
export function atWallTime(wall: CardWallTime, timeZone?: string): number {
  const fields = [wall.year, wall.month - 1, wall.day, wall.hour ?? 0, wall.minute ?? 0, wall.second ?? 0] as const
  return checked(timeZone ? new TZDate(...fields, timeZone) : new Date(...fields), timeZone).getTime()
}
