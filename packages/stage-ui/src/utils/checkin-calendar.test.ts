import { describe, expect, it } from 'vitest'

import { currentUtcMonth } from './checkin-calendar'

describe('checkin calendar helpers', () => {
  it('formats the UTC month key regardless of local timezone offset', () => {
    expect(currentUtcMonth(new Date('2026-12-01T00:30:00Z'))).toBe('2026-12')
    expect(currentUtcMonth(new Date('2026-11-30T23:59:59Z'))).toBe('2026-11')
  })
})
