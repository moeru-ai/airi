import { describe, expect, it } from 'vitest'

import {
  buildCheckInCalendarGrid,
  currentUtcMonth,
  formatUtcMonthLabel,
  getWeekdayShortLabels,
  shiftUtcMonth,
} from './checkin-calendar'

describe('checkin calendar helpers', () => {
  it('formats and shifts UTC month keys across year boundaries', () => {
    expect(currentUtcMonth(new Date('2026-12-08T23:30:00Z'))).toBe('2026-12')
    expect(shiftUtcMonth('2026-01', -1)).toBe('2025-12')
    expect(shiftUtcMonth('2026-12', 1)).toBe('2027-01')
  })

  it('builds a complete 7-column UTC month grid with claimed, today, and future flags', () => {
    // December 2026 starts on Tuesday (2026-12-01) and ends on Thursday (2026-12-31).
    const cells = buildCheckInCalendarGrid(
      '2026-12',
      '2026-12-08',
      [
        { day: '2026-12-06', grantedFlux: 5, streakDays: 1, claimedAt: '2026-12-06T08:00:00Z' },
        { day: '2026-12-08', grantedFlux: 5, streakDays: 2, claimedAt: '2026-12-08T09:00:00Z' },
      ],
      1,
    )

    expect(cells.length % 7).toBe(0)
    expect(cells[0]?.day).toBe('2026-11-30')
    expect(cells[0]?.inMonth).toBe(false)
    expect(cells[cells.length - 1]?.day).toBe('2027-01-03')
    expect(cells[cells.length - 1]?.inMonth).toBe(false)

    const dec6 = cells.find(c => c.day === '2026-12-06')
    expect(dec6?.inMonth).toBe(true)
    expect(dec6?.isToday).toBe(false)
    expect(dec6?.isFuture).toBe(false)
    expect(dec6?.claimed?.streakDays).toBe(1)

    const dec8 = cells.find(c => c.day === '2026-12-08')
    expect(dec8?.isToday).toBe(true)
    expect(dec8?.isFuture).toBe(false)
    expect(dec8?.claimed?.grantedFlux).toBe(5)

    const dec9 = cells.find(c => c.day === '2026-12-09')
    expect(dec9?.isFuture).toBe(true)
    expect(dec9?.claimed).toBeNull()
  })

  it('handles leap-year February correctly', () => {
    const cells = buildCheckInCalendarGrid('2028-02', '2028-02-29', [], 1)
    const inMonthDays = cells.filter(c => c.inMonth)
    expect(inMonthDays).toHaveLength(29)
    expect(inMonthDays[28]?.day).toBe('2028-02-29')
    expect(inMonthDays[28]?.isToday).toBe(true)
  })

  it('formats localized month titles and 7 weekday headers', () => {
    expect(formatUtcMonthLabel('2026-12', 'en')).toContain('2026')
    expect(getWeekdayShortLabels('en', 1)).toHaveLength(7)
    expect(getWeekdayShortLabels('zh-Hans', 1)).toHaveLength(7)
  })
})
