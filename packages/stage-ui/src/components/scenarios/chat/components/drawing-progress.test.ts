import type { Drawing } from './drawing-progress'

import { describe, expect, it } from 'vitest'

import { summarizeDrawings } from './drawing-progress'

const a: Drawing = { stepId: 'a', authorization: 'granted', dispatch: 'delivered', result: 'verified', freshness: 'unchanged' }
const b: Drawing = { ...a, stepId: 'b' }
const c: Drawing = { ...a, stepId: 'c' }

describe('drawing export progress', () => {
  it('reports a single pending file by name, independent of delivery order', () => {
    const waiting = summarizeDrawings([b, { ...c, result: 'unknown' }, a])
    expect(waiting).toMatchObject({ count: 2, note: 'waiting', name: 'C.pdf' })
    expect(waiting.rows.map(row => row.status)).toEqual(['matched', 'matched', 'waiting'])
    expect(summarizeDrawings([a, b, c])).toMatchObject({ count: 3, note: 'matched' })
  })

  it.each(['changed', 'dependency_changed'] as const)('drops the previous match after a %s update', (freshness) => {
    const edited = summarizeDrawings([a, b, { ...c, freshness }])
    expect(edited).toMatchObject({ count: 2, note: 'stale', name: 'C.pdf' })
    expect(edited.rows[2].status).toBe('stale')
  })

  it('keeps a missing dispatch distinct from a closed preview', () => {
    const unknown = summarizeDrawings([a, b, { ...c, dispatch: 'unknown', result: 'unknown' }])
    expect(unknown).toMatchObject({ count: 2, note: 'unknown' })
    expect(unknown.rows[2].status).toBe('unknown')

    const closed = summarizeDrawings([a, b, c], true)
    expect(closed.count).toBeUndefined()
    expect(closed.note).toBe('closed')
    expect(closed.rows.map(row => row.status)).toEqual(['unavailable', 'unavailable', 'unavailable'])
  })

  it('sets duplicate and missing files aside without losing the unique match', () => {
    const partial = summarizeDrawings([a, a, b])
    expect(partial).toMatchObject({ count: 1, note: 'unknown' })
    expect(partial.rows.map(row => row.status)).toEqual(['unknown', 'matched', 'unknown'])
  })

  it('excludes denied, unsent and undated evidence', () => {
    const incomplete = summarizeDrawings([
      { ...a, authorization: 'denied' },
      { ...b, dispatch: 'not_dispatched' },
      { ...c, freshness: 'unknown' },
    ])
    expect(incomplete).toMatchObject({ count: 0, note: 'unknown' })
    expect(incomplete.rows.map(row => row.status)).toEqual(['unknown', 'not-sent', 'unknown'])
  })

  it('distinguishes an explicit mismatch from a pending check', () => {
    const partial = summarizeDrawings([
      { ...a, authorization: 'not_required' },
      { ...b, result: 'not_verified' },
      { ...c, result: 'not_run' },
    ])
    expect(partial).toMatchObject({ count: 1, note: 'unknown' })
    expect(partial.rows.map(row => row.status)).toEqual(['matched', 'mismatch', 'waiting'])
  })
})
