import type { MemoryEntry } from '../../types/memory'

import { describe, expect, it } from 'vitest'

import { deletedMemoryDocuments, GENERAL_MEMORY_DOCUMENT_ID, joinMemories, memoryChangesOf, splitMemories } from '.'

const tea: MemoryEntry = { id: 'tea', description: 'Favorite drink', body: 'Likes oolong tea.', persona: 'card', updatedAt: 1 }
const rust: MemoryEntry = { id: 'rust', description: 'Work', body: 'Writes Rust.', date: '2026-03-01', updatedAt: 2 }

describe('splitMemories', () => {
  it('gives one document for each card and one for the general memories', () => {
    expect(splitMemories([tea, rust])).toEqual({
      card: { '/tea': { description: 'Favorite drink', body: 'Likes oolong tea.', updatedAt: 1 } },
      [GENERAL_MEMORY_DOCUMENT_ID]: { '/rust': { description: 'Work', body: 'Writes Rust.', date: '2026-03-01', updatedAt: 2 } },
    })
  })
})

describe('joinMemories', () => {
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

    expect(result.documents[0]?.added).toEqual([])
    expect(result.documents[0]?.entries).toEqual([{ ...remote, disabled: true }])
  })

  it('rejects a document with an invalid field, and empties a removed document', () => {
    const { documents, invalid } = memoryChangesOf({
      upserts: { card: { '/bad': 'Likes tea.' } },
      removals: [GENERAL_MEMORY_DOCUMENT_ID],
      conflictCopies: [],
    })

    expect(invalid).toEqual(['card'])
    expect(documents).toEqual([{ documentId: GENERAL_MEMORY_DOCUMENT_ID, entries: [], added: [] }])
  })

  it('adds the memories of a lost conflict that differ from the result, under new ids', () => {
    const result = splitMemories([tea]).card!
    const lost = splitMemories([{ ...tea, id: 'tea' }, { id: 'coffee', description: 'Morning drink', body: 'Drinks coffee at 8.', persona: 'card', updatedAt: 3 }]).card!

    const { documents } = memoryChangesOf({ upserts: { card: result }, removals: [], conflictCopies: [{ documentId: 'card', fields: lost }] })

    // The memory that equals the result is the same fact, so only the other one comes back.
    expect(documents).toEqual([{
      documentId: 'card',
      entries: [tea],
      added: [{ description: 'Morning drink', body: 'Drinks coffee at 8.', persona: 'card', updatedAt: 3 }],
    }])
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
