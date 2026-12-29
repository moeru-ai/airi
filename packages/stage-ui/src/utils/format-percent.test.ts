import { describe, expect, it } from 'vitest'

import { formatPercent } from './format-percent'

describe('formatPercent', () => {
  it('formats a ratio as a whole percentage', () => {
    expect(formatPercent(0)).toBe('0%')
    expect(formatPercent(0.4)).toBe('40%')
    expect(formatPercent(1)).toBe('100%')
  })

  it('rounds to the nearest percent', () => {
    expect(formatPercent(0.404)).toBe('40%')
    expect(formatPercent(0.406)).toBe('41%')
  })
})
