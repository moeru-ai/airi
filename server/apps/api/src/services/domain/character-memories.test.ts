import type { Database } from '../../libs/db'

import { beforeEach, describe, expect, it, vi } from 'vitest'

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
    ['a non-boolean disabled flag', '/m', { ...memory, disabled: 'true' }],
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

  it('syncs a disabled memory and keeps its content for a manual restore', async () => {
    const service = createCharacterMemoryService(db)
    const disabled = { ...memory, disabled: true }
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: disabled }])
    expect((await service.list('owner')).documents[0]?.fields[0]?.value).toEqual(disabled)
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 1, value: memory }])
    expect((await service.list('owner')).documents[0]?.fields[0]?.value).toEqual(memory)
    expect(await service.erasures!.list('owner')).toEqual([])
  })

  it('erases a moved memory across all snapshots and preserves unrelated revisions', async () => {
    const service = createCharacterMemoryService(db)
    const due = { ...memory, body: 'Due on Monday.' }
    await service.push('owner', 'card', [
      { key: '/due', baseRevision: 0, value: due },
      { key: '/m', baseRevision: 0, value: memory },
    ])
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 1, removed: true }])
    await service.push('owner', GENERAL_MEMORY_DOCUMENT_ID, [{ key: '/m', baseRevision: 0, value: memory }])
    await service.remove('owner', GENERAL_MEMORY_DOCUMENT_ID, 1)
    await service.push('other', 'card', [{ key: '/m', baseRevision: 0, value: memory }])
    const listener = vi.fn()
    service.onSyncPush(listener)
    await service.erasures!.erase('owner', { ids: ['m'] })
    await service.erasures!.erase('owner', { ids: ['m'] })

    expect(listener).toHaveBeenCalledOnce()
    expect(listener).toHaveBeenCalledWith({ userId: 'owner', event: { fromCursor: 4, cursor: 6 } })
    expect(await service.erasures!.list('owner')).toEqual(['m'])
    expect((await service.snapshot('owner', 'card', 1))?.fields).toEqual([{ key: '/due', value: due }])
    expect(await service.snapshot('owner', GENERAL_MEMORY_DOCUMENT_ID, 1)).toBeNull()
    expect((await service.snapshot('other', 'card', 1))?.fields).toEqual([{ key: '/m', value: memory }])
    expect(await service.erasures!.list('other')).toEqual([])
    expect((await service.currentFields('owner', 'card')).map(row => row.key)).toEqual(['/due'])
  })

  it('blocks an offline update after erasure, even if it moves to a new card or uses revision zero', async () => {
    const first = createCharacterMemoryService(db)
    const second = createCharacterMemoryService(db)
    await first.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: memory }])
    await first.erasures!.erase('owner', { ids: ['m', 'offline'] })
    expect((await second.list('owner')).documents[0]?.deletedAt).not.toBeNull()
    const old = { key: '/m', baseRevision: 1, value: { ...memory, body: 'A later offline edit.' } }
    const unrelated = { key: '/other', baseRevision: 0, value: memory }
    await expect(second.push('owner', 'card', [old, unrelated])).rejects.toMatchObject({ statusCode: 409 })
    await expect(second.push('owner', 'new', [{ ...old, baseRevision: 0 }])).rejects.toMatchObject({ statusCode: 409 })
    await expect(second.push('owner', 'card', [{ ...old, key: '/offline', baseRevision: 0 }])).rejects.toMatchObject({ statusCode: 409 })
    expect(await first.currentFields('owner', 'card')).toEqual([])
    const accepted = await second.push('owner', 'card', [unrelated])
    expect(accepted.document.fields.map(row => row.key)).toEqual(['/other'])
    expect(await first.snapshot('owner', 'card', 1)).toBeNull()
    await first.deleteAllForUser('owner')
    expect(await second.erasures!.list('owner')).toEqual([])
  })

  it('removes the memory content of a deleted account', async () => {
    const service = createCharacterMemoryService(db)
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: memory }])

    await service.deleteAllForUser('owner')

    expect(await db.select().from(schema.characterMemoryFields)).toEqual([])
    expect((await service.list('owner')).documents[0]?.deletedAt).not.toBeNull()
  })
})
