import { describe, expect, it } from 'vitest'

import { resolveMcpRequestTimeouts } from './timeout'

describe('resolveMcpRequestTimeouts (#3962)', () => {
  it('uses 10s default and 15s maxTotalTimeout when timeoutMs is omitted', () => {
    expect(resolveMcpRequestTimeouts()).toEqual({ timeout: 10_000, maxTotalTimeout: 15_000 })
    expect(resolveMcpRequestTimeouts({})).toEqual({ timeout: 10_000, maxTotalTimeout: 15_000 })
  })

  it('extends both timeout and maxTotalTimeout when per-server timeoutMs exceeds 15s', () => {
    expect(resolveMcpRequestTimeouts({ timeoutMs: 45_000 })).toEqual({ timeout: 45_000, maxTotalTimeout: 45_000 })
  })

  it('honors shorter per-server timeoutMs without padding maxTotalTimeout to 15s', () => {
    expect(resolveMcpRequestTimeouts({ timeoutMs: 5_000 })).toEqual({ timeout: 5_000, maxTotalTimeout: 5_000 })
  })

  it('falls back to 10s/15s defaults on invalid runtime timeoutMs values', () => {
    expect(resolveMcpRequestTimeouts({ timeoutMs: 0 })).toEqual({ timeout: 10_000, maxTotalTimeout: 15_000 })
    expect(resolveMcpRequestTimeouts({ timeoutMs: -5 })).toEqual({ timeout: 10_000, maxTotalTimeout: 15_000 })
    expect(resolveMcpRequestTimeouts({ timeoutMs: Number.NaN })).toEqual({ timeout: 10_000, maxTotalTimeout: 15_000 })
  })

  it('preserves the bundled Wayland display-capture timeout floor', () => {
    const waylandFloorMsec = 70_000
    expect(resolveMcpRequestTimeouts({}, { waylandCapture: true, waylandFloorMsec })).toEqual({ timeout: 70_000, maxTotalTimeout: 70_000 })
    expect(resolveMcpRequestTimeouts({ timeoutMs: 5_000 }, { waylandCapture: true, waylandFloorMsec })).toEqual({ timeout: 70_000, maxTotalTimeout: 70_000 })
    expect(resolveMcpRequestTimeouts({ timeoutMs: 120_000 }, { waylandCapture: true, waylandFloorMsec })).toEqual({ timeout: 120_000, maxTotalTimeout: 120_000 })
  })
})
