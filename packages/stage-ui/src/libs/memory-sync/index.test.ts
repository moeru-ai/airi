import type { MemoryEntry } from '../../types/memory'

import { describe, expect, it } from 'vitest'

import { deletedMemoryDocuments, GENERAL_MEMORY_DOCUMENT_ID, joinMemories, memoryChangesOf, splitMemories } from '.'

const tea: MemoryEntry = { id: 'tea', description: 'Favorite drink', body: 'Likes oolong tea.', persona: 'card', updatedAt: 1 }
const rust: MemoryEntry = { id: 'rust', description: 'Work', body: 'Writes Rust.', date: '2026-03-01', updatedAt: 2 }

describe('splitMemories', () => {
  it('sends the merged ids without local sources or history', () => {
    const source = { sessionId: 'session', messageId: 'message', quote: 'Private quote' }
    const value = { ...tea, mergedIds: ['drink', 'morning'] }
    const fields = splitMemories([{ ...value, source, requestSource: source, history: [{ ...tea, source }] }]).card!
    expect(fields['/tea']).toEqual({ description: tea.description, body: tea.body, updatedAt: tea.updatedAt, mergedIds: value.mergedIds })
    expect(joinMemories('card', fields).entries).toEqual([value])
  })

  it('gives one document for each card and one for the general memories', () => {
    expect(splitMemories([tea, rust])).toEqual({
      card: { '/tea': { description: 'Favorite drink', body: 'Likes oolong tea.', updatedAt: 1 } },
      [GENERAL_MEMORY_DOCUMENT_ID]: { '/rust': { description: 'Work', body: 'Writes Rust.', date: '2026-03-01', updatedAt: 2 } },
    })
  })
})

describe('joinMemories', () => {
  it('rejects a merged memory with invalid source ids', () => {
    for (const mergedIds of [[], ['tea'], ['a', 'a'], ['bad/key'], ['a'.repeat(65)]]) {
      const joined = joinMemories('card', { '/tea': { ...tea, mergedIds } })
      expect(joined).toEqual({ entries: [], invalid: true })
    }
  })

  it('keeps a disabled memory disabled on another device', () => {
    const disabled = { ...tea, disabled: true }
    const card = splitMemories([disabled]).card!
    expect(joinMemories('card', card).entries).toEqual([disabled])
  })

  it('turns the fields back into the entries that the split took', () => {
    const documents = splitMemories([tea, rust])

    expect(joinMemories('card', documents.card!)).toEqual({ entries: [tea], invalid: false })
    expect(joinMemories(GENERAL_MEMORY_DOCUMENT_ID, documents[GENERAL_MEMORY_DOCUMENT_ID]!)).toEqual({ entries: [rust], invalid: false })
  })

  it('reports a field of another shape and leaves it out', () => {
    const joined = joinMemories('card', { '/tea': { description: 'Favorite drink', body: 'Likes oolong tea.', updatedAt: 1 }, '/bad': 'Likes tea.' })

    expect(joined).toEqual({ entries: [tea], invalid: true })
  })
})

describe('memoryChangesOf', () => {
  it('rejects an oversized conflict union without discarding the local aliases', () => {
    const local = { ...rust, mergedIds: Array.from({ length: 1000 }, (_, index) => `item-${index}`) }
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const result = memoryChangesOf({
      upserts: splitMemories([{ ...rust, mergedIds: ['extra'] }]),
      removals: [],
      conflictCopies: [{ documentId: id, fields: splitMemories([local])[id]! }],
    })
    expect(result).toEqual({ documents: [], invalid: [id] })
    expect(local.mergedIds).toHaveLength(1000)
  })

  it.each(['local', 'remote'])('keeps the %s pause over a concurrent edit without creating a readable copy', (side) => {
    const edited = { ...tea, body: 'Likes black tea.', updatedAt: 4 }
    const paused = { ...tea, disabled: true, updatedAt: 3 }
    const local = side === 'local' ? paused : edited
    const remote = side === 'remote' ? paused : edited
    const result = memoryChangesOf({
      upserts: splitMemories([remote]),
      removals: [],
      conflictCopies: [{ documentId: 'card', fields: splitMemories([local]).card! }],
    })

    expect(result.documents[0]?.conflicts).toEqual([local])
    expect(result.documents[0]?.entries).toEqual([{ ...remote, disabled: true }])
  })

  it('rejects a document with an invalid field, and empties a removed document', () => {
    const { documents, invalid } = memoryChangesOf({
      upserts: { card: { '/bad': 'Likes tea.' } },
      removals: [GENERAL_MEMORY_DOCUMENT_ID],
      conflictCopies: [],
    })

    expect(invalid).toEqual(['card'])
    expect(documents).toEqual([{ documentId: GENERAL_MEMORY_DOCUMENT_ID, entries: [] }])
  })

  it('keeps local edits under their original ids after an ordinary removal', () => {
    const result = splitMemories([tea]).card!
    const lost = splitMemories([{ ...tea, id: 'tea' }, { id: 'coffee', description: 'Morning drink', body: 'Drinks coffee at 8.', persona: 'card', updatedAt: 3 }]).card!

    const { documents } = memoryChangesOf({ upserts: { card: result }, removals: [], conflictCopies: [{ documentId: 'card', fields: lost }] })

    expect(documents).toEqual([{
      documentId: 'card',
      entries: [tea, { id: 'coffee', description: 'Morning drink', body: 'Drinks coffee at 8.', persona: 'card', updatedAt: 3 }],
    }])
  })

  it('keeps the losing budget in local history under the original id', () => {
    const local = { ...tea, body: '6,000' }
    const remote = { ...tea, body: '5,500' }
    const { documents } = memoryChangesOf({
      upserts: splitMemories([remote]),
      removals: [],
      conflictCopies: [{ documentId: 'card', fields: splitMemories([local]).card! }],
    })
    expect(documents).toEqual([{ documentId: 'card', entries: [remote], conflicts: [local] }])
  })

  it('applies the pause to the moved id across documents', () => {
    const paused = { ...tea, disabled: true }
    const moved = { ...tea, persona: undefined }
    const { documents } = memoryChangesOf({
      upserts: splitMemories([moved]),
      removals: ['card'],
      conflictCopies: [{ documentId: 'card', fields: splitMemories([paused]).card! }],
    })
    expect(documents).toEqual([
      { documentId: GENERAL_MEMORY_DOCUMENT_ID, entries: [{ ...moved, disabled: true }], conflicts: [paused] },
      { documentId: 'card', entries: [] },
    ])
  })
})

describe('deletedMemoryDocuments', () => {
  const synced = {
    documents: {
      luna: { revision: 2, fields: { '/m1': { revision: 1, value: {} }, '/m2': { revision: 2, value: {} } } },
      [GENERAL_MEMORY_DOCUMENT_ID]: { revision: 1, fields: { '/g1': { revision: 1, value: {} } } },
    },
  }

  it('reports a document whose memories this device removed', () => {
    expect(deletedMemoryDocuments(synced, { [GENERAL_MEMORY_DOCUMENT_ID]: {} }, new Set(['m1', 'm2', 'g1']))).toEqual(new Set(['luna']))
  })

  // The memories were lost on this device, or never downloaded. The run takes them from the server.
  it('reports no document when this device holds no record of its memories', () => {
    expect(deletedMemoryDocuments(synced, {}, new Set())).toEqual(new Set())
  })

  it('reports no document that this device still holds', () => {
    expect(deletedMemoryDocuments(synced, { luna: {}, [GENERAL_MEMORY_DOCUMENT_ID]: {} }, new Set(['m1', 'g1']))).toEqual(new Set())
  })
})
