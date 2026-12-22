import type { MemoryEntry } from '../types/memory'

import { describe, expect, it } from 'vitest'

import { memoryCatalogFor, memoryIndexFor, readMemoryPage, searchMemoryEntries } from './memory-context'
import { encodeMemoryKnowledge } from './memory-knowledge'

function fact(id: string, body: string, persona?: string): MemoryEntry {
  return { id, description: `Fact ${id}`, body, persona, updatedAt: Number(id) || 1 }
}

describe('bounded memory context', () => {
  // https://github.com/moeru-ai/airi/issues/3786
  // ROOT CAUSE:
  // The prompt listed every description. Imported memories grew the prefix without a limit.
  // Budgeted selection keeps the prefix bounded, and search reaches omitted facts without deleting them.
  it('issue #3786: keeps large memory outside the prompt and recalls omitted facts', () => {
    const entries = Array.from({ length: 200 }, (_, index) => ({ ...fact(String(index), `Tea preference key${index}end`, 'airi'), description: '茶'.repeat(150) }))
    const snapshot = structuredClone(entries)
    const index = memoryIndexFor(entries, 'airi')
    expect(new TextEncoder().encode(index).length).toBeLessThanOrEqual(4096)
    expect(index).toContain('additional memories')
    expect(index).not.toContain('- 0:')
    const result = JSON.parse(searchMemoryEntries(entries, 'airi', 'key0end', 0))
    expect(result.hits[0]).toMatchObject({ id: '0', body: 'Tea preference key0end', scope: 'own' })
    expect(entries).toEqual(snapshot)
  })

  it('keeps card memories private and lists general memories once without a character', () => {
    const entries = [fact('1', 'tea', 'airi'), fact('2', 'tea', 'other'), fact('3', 'tea')]
    const result = JSON.parse(searchMemoryEntries(entries, 'airi', 'TEA', 0))
    expect(result.hits.map((hit: MemoryEntry) => hit.id)).toEqual(['3', '1'])
    expect(memoryIndexFor(entries, '')).toBe('General:\n- 3: Fact 3')
    expect(JSON.parse(searchMemoryEntries(entries, '', '', 0)).hits.map((hit: MemoryEntry) => hit.id)).toEqual(['3'])
  })

  it('pages every matching memory and uses corrected facts on the next search', () => {
    const entries = Array.from({ length: 30 }, (_, index) => fact(String(index), 'likes tea', 'airi'))
    const ids: string[] = []
    let offset = 0
    for (;;) {
      const result = JSON.parse(searchMemoryEntries(entries, 'airi', '', offset))
      ids.push(...result.hits.map((hit: MemoryEntry) => hit.id))
      if (result.nextOffset === null)
        break
      offset = result.nextOffset
    }
    expect(new Set(ids).size).toBe(30)
    expect(ids).toHaveLength(30)
    entries[0]!.body = 'prefers coffee'
    expect(JSON.parse(searchMemoryEntries(entries, 'airi', 'coffee', 0)).hits).toEqual([expect.objectContaining({ id: '0', body: 'prefers coffee' })])
    expect(JSON.parse(searchMemoryEntries(entries, 'airi', 'tea', 0)).total).toBe(29)
    expect(JSON.parse(searchMemoryEntries(entries, 'airi', 'unrelated', 0)).hits).toEqual([])
  })

  it('demotes oversized bodies to descriptions and counts JSON escaping and Unicode bytes', () => {
    const entries = Array.from({ length: 12 }, (_, index) => fact(String(index), '\u0000茶😀"\\'.repeat(5000), 'airi'))
    const text = searchMemoryEntries(entries, 'airi', '', 0)
    const result = JSON.parse(text)
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(8192)
    expect(result.hits).toHaveLength(12)
    expect(result.hits.every((hit: { representation: string }) => hit.representation === 'index')).toBe(true)
    expect(result.omitted).toBe(0)
  })

  it('matches normalized Unicode and searches body text absent from the description', () => {
    const entries = [fact('1', 'Likes ＴＥＡ and 茉莉花茶.', 'airi')]
    expect(JSON.parse(searchMemoryEntries(entries, 'airi', 'tea', 0)).total).toBe(1)
    expect(JSON.parse(searchMemoryEntries(entries, 'airi', '茉莉花茶', 0)).total).toBe(1)
  })

  it('reads structured knowledge directly and uses exact body pages when a document exceeds the budget', () => {
    const body = encodeMemoryKnowledge({
      kind: 'boundary',
      topic: 'Conversation',
      tags: ['tone'],
      importance: 'high',
      content: 'Ask before using a nickname.',
      evidence: 'The owner stated this boundary.',
    }, { sessionId: 'correlationidentifier', turnId: 'turn-1' })
    const entry = fact('1', body, 'airi')
    expect(JSON.parse(readMemoryPage(entry, 0, 8192))).toMatchObject({ representation: 'knowledge', knowledge: { kind: 'boundary', content: 'Ask before using a nickname.' }, nextOffset: null })
    let offset = 0
    let restored = ''
    for (;;) {
      const output = readMemoryPage(entry, offset, 256)
      expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(256)
      const page = JSON.parse(output)
      restored += page.body
      if (page.nextOffset === null)
        break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    }
    expect(restored).toBe(body)
    expect(memoryIndexFor([entry], 'airi')).toContain('[boundary: Conversation]')
    expect(JSON.parse(searchMemoryEntries([entry], 'airi', 'nickname', 0)).hits[0]).toMatchObject({ representation: 'knowledge', kind: 'boundary', knowledge: { content: 'Ask before using a nickname.' } })
    expect(JSON.parse(searchMemoryEntries([entry], 'airi', 'correlationidentifier', 0)).hits).toEqual([])
  })

  it('filters categorized memories by owner, normalized tags, and topic', () => {
    const input = { kind: 'preference' as const, topic: 'Conversation', tags: ['ＴＯＮＥ'], importance: 'normal' as const, content: 'Gentle tone.', evidence: 'The owner asked.' }
    const body = encodeMemoryKnowledge(input, null)
    const entries = [fact('1', body, 'airi'), fact('2', body, 'other'), fact('3', body), fact('4', 'Plain text.', 'airi')]
    const result = JSON.parse(memoryCatalogFor(entries, 'airi', { kind: 'preference', topic: 'CONVERSATION', tags: [' Tone '], offset: 0 }))
    expect(result.total).toBe(2)
    expect(result.categories.preference).toBe(2)
    expect(result.hits.map((hit: MemoryEntry) => hit.id)).toEqual(['3', '1'])
    expect(JSON.parse(memoryCatalogFor(entries, '', { kind: 'all', topic: '', tags: [], offset: 0 })).hits.map((hit: MemoryEntry) => hit.id)).toEqual(['3'])
    expect(JSON.parse(memoryCatalogFor(entries, 'airi', { kind: 'unclassified', topic: '', tags: [], offset: 0 })).hits.map((hit: MemoryEntry) => hit.id)).toEqual(['4'])
  })

  it('pages every catalog entry even when metadata reaches the byte budget before twelve entries', () => {
    const body = encodeMemoryKnowledge({
      kind: 'fact',
      topic: '茶'.repeat(80),
      tags: Array.from({ length: 6 }, (_, index) => `${index}${'茶'.repeat(39)}`),
      importance: 'normal',
      content: 'A fact.',
      evidence: 'A statement.',
    }, null)
    const entries = Array.from({ length: 30 }, (_, index) => ({ ...fact(String(index), body, 'airi'), description: '茶'.repeat(150) }))
    const ids: string[] = []
    let offset = 0
    for (;;) {
      const output = memoryCatalogFor(entries, 'airi', { kind: 'all', topic: '', tags: [], offset })
      expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(8192)
      const page = JSON.parse(output)
      expect(page.hits.length).toBeGreaterThan(0)
      expect(page.hits.length).toBeLessThan(12)
      ids.push(...page.hits.map((hit: MemoryEntry) => hit.id))
      if (page.nextOffset === null)
        break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    }
    expect(ids).toHaveLength(30)
    expect(new Set(ids).size).toBe(30)
  })
})
