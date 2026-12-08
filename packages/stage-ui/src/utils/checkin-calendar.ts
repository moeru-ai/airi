import { UTCDate } from '@date-fns/utc'
import { format } from 'date-fns'

export interface DailyCheckInCalendarEntry {
  day: string
  grantedFlux: number
  streakDays: number
  claimedAt: string
}

/** Formats the UTC month key (`yyyy-MM`) for a date. */
export function currentUtcMonth(date: Date = new Date()): string {
  return format(new UTCDate(date.getTime()), 'yyyy-MM')
}
