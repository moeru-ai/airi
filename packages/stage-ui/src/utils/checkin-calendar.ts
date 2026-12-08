import { UTCDate } from '@date-fns/utc'
import { addDays, addMonths, eachDayOfInterval, endOfMonth, endOfWeek, format, startOfMonth, startOfWeek } from 'date-fns'

export interface DailyCheckInCalendarEntry {
  day: string
  grantedFlux: number
  streakDays: number
  claimedAt: string
}

export interface CheckInCalendarCell {
  /** UTC date in `yyyy-MM-dd` format. */
  day: string
  dayOfMonth: number
  inMonth: boolean
  isToday: boolean
  isFuture: boolean
  claimed: DailyCheckInCalendarEntry | null
}

const MONTH_KEY_RE = /^(\d{4})-(\d{2})$/

function parseUtcMonthStart(month: string): UTCDate {
  const match = MONTH_KEY_RE.exec(month)
  if (!match)
    throw new RangeError(`Invalid UTC month key: ${month}`)
  const year = Number.parseInt(match[1], 10)
  const monthIndex = Number.parseInt(match[2], 10) - 1
  if (monthIndex < 0 || monthIndex > 11)
    throw new RangeError(`Invalid UTC month key: ${month}`)
  return new UTCDate(year, monthIndex, 1)
}

/** Formats the UTC month key (`yyyy-MM`) for a date. */
export function currentUtcMonth(date: Date = new Date()): string {
  return format(new UTCDate(date.getTime()), 'yyyy-MM')
}

/** Shifts a `yyyy-MM` UTC month key by `delta` months. */
export function shiftUtcMonth(month: string, delta: number): string {
  const start = parseUtcMonthStart(month)
  return format(addMonths(start, delta), 'yyyy-MM')
}

/** Formats a `yyyy-MM` UTC month key for display in the given locale. */
export function formatUtcMonthLabel(month: string, locale: string): string {
  const start = parseUtcMonthStart(month)
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(start)
}

/** Returns short localized weekday column headers starting on `weekStartsOn` (0 = Sunday, 1 = Monday). */
export function getWeekdayShortLabels(locale: string, weekStartsOn: 0 | 1 = 1): string[] {
  // 2024-01-07 is a Sunday in UTC, so adding weekStartsOn gives the anchor weekday.
  const anchor = new UTCDate(2024, 0, 7 + weekStartsOn)
  const formatter = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
  return Array.from({ length: 7 }, (_, offset) => formatter.format(addDays(anchor, offset)))
}

/**
 * Builds the 7-column UTC calendar grid covering every week that touches `month`.
 * All dates use UTC calendar boundaries to match Cloud daily check-in buckets.
 */
export function buildCheckInCalendarGrid(
  month: string,
  today: string,
  claimedDays: ReadonlyArray<DailyCheckInCalendarEntry>,
  weekStartsOn: 0 | 1 = 1,
): CheckInCalendarCell[] {
  const monthStart = startOfMonth(parseUtcMonthStart(month))
  const monthEnd = endOfMonth(monthStart)
  const gridStart = startOfWeek(monthStart, { weekStartsOn })
  const gridEnd = endOfWeek(monthEnd, { weekStartsOn })

  const claimedByDay = new Map<string, DailyCheckInCalendarEntry>()
  for (const entry of claimedDays)
    claimedByDay.set(entry.day, entry)

  return eachDayOfInterval({ start: gridStart, end: gridEnd }).map((date) => {
    const utcDate = new UTCDate(date.getTime())
    const day = format(utcDate, 'yyyy-MM-dd')
    return {
      day,
      dayOfMonth: utcDate.getUTCDate(),
      inMonth: day.startsWith(`${month}-`),
      isToday: day === today,
      isFuture: day > today,
      claimed: claimedByDay.get(day) ?? null,
    }
  })
}
