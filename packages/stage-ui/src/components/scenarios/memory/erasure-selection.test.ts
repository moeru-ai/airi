import type { MemoryErasureItem, MemoryErasurePreview } from '../../../types/memory'

import { describe, expect, it } from 'vitest'

import { reviewSelection, selectedRange } from './erasure-selection'

const source: MemoryErasureItem = { kind: 'message', key: 'turn', manual: true, text: 'Due Tuesday.\r\nCost 5000.' }
const copy: MemoryErasureItem = { kind: 'message', key: 'copy', manual: true, text: 'A budget of 5000.' }
const note: MemoryErasureItem = { kind: 'memory', key: 'note', text: 'Previous budget 5000.' }
const initial: MemoryErasurePreview = { id: 'fact', token: 'one', targets: [source], candidates: [copy, note] }

describe('memory erasure selections', () => {
  it('keeps unchanged selections after a memory adds another source to the review', () => {
    const first = reviewSelection(initial)
    expect(first.selected.size).toBe(0)
    first.selected.add(copy.key)
    first.ranges.set(source.key, { start: 14, end: 23 })
    first.ranges.set(copy.key, { start: 2, end: 16 })
    const next = { ...initial, token: 'two', selectedMemoryIds: [note.key], targets: [{ ...source }, { ...source, key: 'more' }] }
    const updated = reviewSelection(next, initial, first)
    expect(updated.selected).toEqual(new Set([note.key, copy.key]))
    expect(updated.ranges).toEqual(first.ranges)
    expect(updated.ranges.has('more')).toBe(false)
  })

  it('drops stale offsets and newly unrelated candidates even if a key matches', () => {
    const first = reviewSelection(initial)
    first.selected.add(copy.key)
    first.ranges.set(source.key, { start: 14, end: 23 })
    const next = { ...initial, token: 'two', targets: [{ ...source, text: 'Cost 3000.' }], candidates: [{ ...copy, persona: 'other' }] }
    const updated = reviewSelection(next, initial, first)
    expect(updated.selected.size).toBe(0)
    expect(updated.ranges.size).toBe(0)
  })

  it('maps textarea offsets back to stored text and requires permission for a whole sentence', () => {
    expect(selectedRange(source, 13, 22)).toEqual({ start: 14, end: 23 })
    expect(selectedRange(source, 0, source.text.length - 1)).toBeUndefined()
    expect(selectedRange(copy, 0, copy.text.length)).toBeUndefined()
    expect(selectedRange({ ...copy, allowWhole: true }, 0, copy.text.length)).toEqual({ start: 0, end: copy.text.length })
    expect(selectedRange({ ...source, text: '🎨 cost' }, 1, 4)).toBeUndefined()
  })
})
