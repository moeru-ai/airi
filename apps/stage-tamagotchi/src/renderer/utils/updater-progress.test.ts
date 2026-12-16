import { describe, expect, it } from 'vitest'

import { formatDownloadPercentAndSize, formatDownloadSizeProgress } from './updater-progress'

describe('updater-progress', () => {
  it('formats transferred and total bytes when total size is known', () => {
    const progress = {
      percent: 3,
      bytesPerSecond: 1_258_291,
      transferred: 15_938_355,
      total: 536_870_912,
    }

    expect(formatDownloadSizeProgress(progress)).toBe('15.2 MB / 512.0 MB')
    expect(formatDownloadPercentAndSize(progress)).toBe('3.0% · 15.2 MB / 512.0 MB')
  })

  it('omits size when total size is zero or missing', () => {
    expect(formatDownloadSizeProgress(undefined)).toBe('')
    expect(formatDownloadPercentAndSize(undefined)).toBe('0.0%')
    expect(formatDownloadSizeProgress({ percent: 70, bytesPerSecond: 0, transferred: 0, total: 0 })).toBe('')
    expect(formatDownloadPercentAndSize({ percent: 70, bytesPerSecond: 0, transferred: 0, total: 0 })).toBe('70.0%')
  })

  it('clamps transferred bytes within zero and total size', () => {
    expect(formatDownloadSizeProgress({ percent: 100, bytesPerSecond: 1024, transferred: 2048, total: 1024 })).toBe('1.0 KB / 1.0 KB')
    expect(formatDownloadSizeProgress({ percent: 0, bytesPerSecond: 0, transferred: -10, total: 1024 })).toBe('0 B / 1.0 KB')
  })
})
