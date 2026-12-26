import { TZDate } from '@date-fns/tz'

/**
 * The date and the time of a moment, as a card script reads them from `dates.parts`. `month` counts from 1, and
 * `weekday` from 0 for Sunday. `leap` marks a leap month of a lunisolar calendar, for example the lunar calendar.
 */
interface CardDateParts {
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
interface CardWallTime {
  year: number
  month: number
  day: number
  hour?: number
  minute?: number
  second?: number
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * The calendars that read as numbers. Intl gives other calendars a month name, as the Hebrew one, or a year of an era,
 * as the Japanese one, and a card reads wrong dates from them.
 */
const CALENDARS = ['gregory', 'chinese', 'dangi']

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
  if (!Number.isFinite(at))
    throw new RangeError('dates.parts takes a moment in milliseconds since the epoch, for example Date.now().')
  if (calendar !== undefined && !CALENDARS.includes(calendar))
    throw new RangeError(`"${calendar}" is not a calendar of dates. Use one of ${CALENDARS.join(', ')}.`)
  if (!calendar || calendar === 'gregory') {
    const date = checked(timeZone ? new TZDate(at, timeZone) : new Date(at), timeZone)
    return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(), weekday: date.getDay() }
  }
  // date-fns knows only the Gregorian calendar, so another calendar reads through Intl. The lunar calendar gives the
  // Gregorian year in which its year starts as `relatedYear`, and a leap month as "6bis".
  const zone = timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
  const key = `${calendar}\n${zone}`
  let format = calendarFormats.get(key)
  if (!format) {
    // The zone of the device can change while the app runs, so the key names the zone of now.
    format = new Intl.DateTimeFormat(`en-u-ca-${calendar}`, { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23', weekday: 'short' })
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
  // A field that is no number makes an invalid date here. The check of the time zone names such a date wrong.
  if (![wall?.year, wall?.month, wall?.day, wall?.hour ?? 0, wall?.minute ?? 0, wall?.second ?? 0].every(Number.isFinite))
    throw new RangeError('dates.at takes { year, month, day } as numbers, with hour, minute, and second as numbers if you need them.')
  const fields = [wall.year, wall.month - 1, wall.day, wall.hour ?? 0, wall.minute ?? 0, wall.second ?? 0] as const
  return checked(timeZone ? new TZDate(...fields, timeZone) : new Date(...fields), timeZone).getTime()
}

// NOTICE:
// QuickJS is one hour wrong for local date fields near a change of summer time: `setHours(8)` on 2026-03-08 in
// America/Los_Angeles gives 09:00. Card scripts run local `Date` operations here, in V8.
// Source: quickjs-emscripten 0.32.0 compared with V8 under `TZ=America/Los_Angeles`.
// Removal condition: QuickJS converts local fields as V8 does.
export const LOCAL_SETTERS = ['setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds', 'setMilliseconds'] as const

/**
 * Runs a local `Date` operation of a card script in V8, with the arguments that the script gave: `new Date(...args)`
 * without `at`, or the setter `method` on the moment `at`. The numbers come as text, so `NaN` and a missing argument
 * read as `Date` reads them. It returns `NaN` for an invalid moment.
 *
 * @example
 * localDate({ args: ['2026', '2', '8', '8'] })
 * // => the moment of 2026-03-08 08:00 on this device
 * localDate({ at: '1797548400000', method: 'setHours', args: [] })
 * // => NaN
 */
export function localDate(request: { at?: string, method?: string, args: string[] }): number {
  const args = request.args.map(Number)
  if (request.at === undefined)
    return Reflect.construct(Date, args).getTime()
  const method = LOCAL_SETTERS.find(setter => setter === request.method)
  if (!method)
    throw new RangeError(`Date has no local setter "${request.method}".`)
  const date = new Date(Number(request.at))
  return Reflect.apply(date[method], date, args) as number
}
