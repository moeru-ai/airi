import { parse, safeParse } from 'valibot'
import { describe, expect, it } from 'vitest'

import { memoryForImport, memoryStateSchema } from './data-maintenance-schemas'

describe('memory backup validation', () => {
  const current = { id: 'fixture', description: 'Deadline', body: 'Monday', updatedAt: 2 }
  const past = { description: 'Deadline', body: 'Saturday', updatedAt: 1 }

  it('keeps entries without source data and dated imports', () => {
    const data = { enabled: true, entries: [current, { ...current, id: 'imported', date: '2026-01-01' }] }
    expect(parse(memoryStateSchema, data)).toEqual(data)
  })

  it('validates disabled entries and the sources of their previous versions', () => {
    const source = { sessionId: 'fixture-session', messageId: 'original', task: true }
    const entry = { ...current, disabled: true, history: [{ ...past, source }] }
    const data = { enabled: false, entries: [entry] }
    expect(parse(memoryStateSchema, data)).toEqual(data)
    expect(safeParse(memoryStateSchema, { ...data, entries: [entry, entry] }).success).toBe(false)
  })

  it('reuses only locally verified sources, including the sources of previous versions', () => {
    const source = { sessionId: 'session', messageId: 'original' }
    const local = { ...current, source: { ...source, quote: 'Monday' }, history: [{ ...past, source }] }
    const incoming = { ...current, source: { ...source, quote: 'Different' }, history: [{ ...past, source }] }
    const data = { enabled: true, entries: [incoming] }
    expect(memoryForImport(data, [local]).entries).toEqual([local])
    expect(memoryForImport(data, []).entries).toEqual([{ ...current, history: [past] }])
    expect(memoryForImport(data, [{ ...local, erasurePending: true }]).entries).toEqual([{ ...current, history: [past] }])
    expect(memoryForImport(data, [{ ...local, body: 'Friday' }]).entries[0]?.source).toBeUndefined()
    expect(memoryForImport(data, [{ ...local, source: { ...source, task: true } }]).entries[0]?.source).toBeUndefined()
    expect(() => memoryForImport(data, [{ ...local, persona: 'other' }])).toThrow()
  })

  it('keeps only local correction requests and merged ids on restore', () => {
    const requestSource = { sessionId: 'session', messageId: 'request', quote: 'Actually, Monday' }
    const local = { ...current, requestSource, mergedIds: ['merged'], history: [{ ...past, requestSource }] }
    const incoming = {
      ...current,
      requestSource: { ...requestSource, quote: 'Different' },
      mergedIds: ['unrelated'],
      history: [{ ...past, requestSource: { ...requestSource, messageId: 'unrelated' } }],
    }
    const data = { enabled: true, entries: [incoming] }
    expect(memoryForImport(data, [local]).entries).toEqual([{ ...local, history: [past] }])
    expect(memoryForImport(data, []).entries).toEqual([{ ...current, history: [past] }])
    expect(memoryForImport({ enabled: true, entries: [{ ...current, history: [past] }] }, [local]).entries).toEqual([local])
  })

  it('matches merged revisions with the same timestamp by content and source', () => {
    const first = { ...past, source: { sessionId: 'chat', messageId: 'first', quote: 'Saturday' } }
    const second = { ...past, body: 'Sunday', source: { sessionId: 'chat', messageId: 'second', quote: 'Sunday' } }
    const entry = { ...current, history: [first, second] }
    expect(memoryForImport({ enabled: true, entries: [entry] }, [entry]).entries).toEqual([entry])
  })

  it.each([
    { id: undefined },
    { id: 'unsafe/id' },
    { id: 'a'.repeat(65) },
    { mergedIds: ['invalid:id'] },
    { requestSource: { messageId: 'unscoped' } },
    { disabled: 'false' },
    { erasurePending: true },
    { source: { messageId: 'unscoped' } },
    { history: [{ ...past, source: { sessionId: 'session', messageId: '' } }] },
    { history: [{ ...past, body: '  ' }] },
    { history: [{ ...past, history: [past] }] },
  ])('rejects malformed metadata %j', (metadata) => {
    const data = { enabled: true, entries: [{ ...current, ...metadata }] }
    expect(safeParse(memoryStateSchema, data).success).toBe(false)
  })
})
