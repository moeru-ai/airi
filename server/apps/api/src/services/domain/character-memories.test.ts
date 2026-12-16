import type { Database } from '../../libs/db'

import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createCharacterMemoryService, GENERAL_MEMORY_DOCUMENT_ID } from './character-memories'

import * as schema from '../../schemas'

const memory = { description: 'Favorite drink', body: 'Likes oolong tea.', updatedAt: 1_700_000_000_000 }

describe('characterMemoryService', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB(schema)
  })

  it('stores the memories of a card and the general memories as separate documents', async () => {
    const service = createCharacterMemoryService(db)

    await service.push('owner', 'card', [{ key: '/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', baseRevision: 0, value: memory }])
    await service.push('owner', GENERAL_MEMORY_DOCUMENT_ID, [{ key: '/general-1', baseRevision: 0, value: memory }])

    const { documents } = await service.list('owner')
    expect(documents.map(document => document.id).sort()).toEqual(['card', GENERAL_MEMORY_DOCUMENT_ID].sort())
    expect(await db.select().from(schema.characterMemoryFields)).toHaveLength(2)
  })

  it.each([
    ['a key without a slash', 'memory', memory],
    ['a nested key', '/a/b', memory],
    ['an empty body', '/m', { ...memory, body: '' }],
    ['a missing time', '/m', { description: 'd', body: 'b' }],
    ['an extra property', '/m', { ...memory, persona: 'card' }],
    ['a text value', '/m', 'Likes tea.'],
  ])('rejects %s', async (_name, key, value) => {
    const service = createCharacterMemoryService(db)

    await expect(service.push('owner', 'card', [{ key, baseRevision: 0, value }])).rejects.toMatchObject({ statusCode: 400 })
    expect(await db.select().from(schema.characterMemories)).toEqual([])
  })

  it('accepts the removal of a memory', async () => {
    const service = createCharacterMemoryService(db)
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: memory }])

    const result = await service.push('owner', 'card', [{ key: '/m', baseRevision: 1, removed: true }])

    expect(result.conflicts).toEqual([])
    expect(result.document.fields).toEqual([])
  })

  it('keeps the memories before a deletion for a restore', async () => {
    const service = createCharacterMemoryService(db)
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: memory }])

    await service.remove('owner', 'card', 1)

    const snapshot = await service.snapshot('owner', 'card', 1)
    expect(snapshot?.fields).toEqual([{ key: '/m', value: memory }])
  })

  it('removes the memory content of a deleted account', async () => {
    const service = createCharacterMemoryService(db)
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: memory }])

    await service.deleteAllForUser('owner')

    expect(await db.select().from(schema.characterMemoryFields)).toEqual([])
    expect((await service.list('owner')).documents[0]?.deletedAt).not.toBeNull()
  })
})
