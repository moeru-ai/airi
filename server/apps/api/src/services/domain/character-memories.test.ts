import type { Database } from '../../libs/db'

import { sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createCharacterMemoryService, GENERAL_MEMORY_DOCUMENT_ID } from './character-memories'

import * as schema from '../../schemas'

const memory = { description: 'Favorite drink', body: 'Likes oolong tea.', updatedAt: 1_700_000_000_000 }

describe('characterMemoryService', () => {
  let db: Database

  beforeAll(async () => {
    db = await mockDB(schema)
  })

  beforeEach(async () => {
    // Reset the memories and their change feed without starting another PGlite instance.
    await db.execute(sql`truncate table
      ${schema.characterMemories}, ${schema.characterMemoryFields},
      ${schema.characterMemoryMerges}, ${schema.characterMemoryErasures}, ${schema.characterMemoryPauses},
      ${schema.accountChanges}, ${schema.accountSyncCursors}`)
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
    ['its own ID in a merge', '/m', { ...memory, mergedIds: ['m'] }],
    ['a repeated member', '/m', { ...memory, mergedIds: ['a', 'a'] }],
    ['an invalid member', '/m', { ...memory, mergedIds: ['/a'] }],
    ['an empty merge', '/m', { ...memory, mergedIds: [] }],
    ['a text value', '/m', 'Likes tea.'],
  ])('rejects %s', async (_name, key, value) => {
    const service = createCharacterMemoryService(db)

    await expect(service.push('owner', 'card', [{ key, baseRevision: 0, value }])).rejects.toMatchObject({ statusCode: 400 })
    expect(await db.select().from(schema.characterMemories)).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3954#discussion_r5059267440
  // ROOT CAUSE:
  // A fast API clock put the old active revision ahead of the pause after removal.
  // The account lock now orders pause changes independently of replica clocks.
  it('keeps a pause across a separate removal when the next API instance has a slower clock', async () => {
    const first = createCharacterMemoryService(db)
    const second = createCharacterMemoryService(db)
    const source = { key: '/b', baseRevision: 0, value: memory }
    const target = { key: '/a', baseRevision: 0, value: { ...memory, mergedIds: ['b'] } }

    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(1_800_000_060_000)
      await first.push('owner', 'card', [source])
      vi.setSystemTime(1_800_000_000_000)
      await second.push('owner', 'card', [{ ...source, baseRevision: 1, value: { ...memory, disabled: true } }])
      await second.push('owner', 'card', [{ key: '/b', baseRevision: 2, removed: true }])

      await expect(first.push('owner', 'next', [target])).rejects.toMatchObject({ statusCode: 409 })
      const paused = { ...target, value: { ...target.value, disabled: true } }
      expect((await first.push('owner', 'next', [paused])).conflicts).toEqual([])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('allows a merge after a manual resume on a different card with a slower clock', async () => {
    const service = createCharacterMemoryService(db)
    const paused = { key: '/b', baseRevision: 0, value: { ...memory, disabled: true } }
    await service.push('owner', 'first', [paused])
    await service.push('owner', 'first', [{ key: '/b', baseRevision: 1, removed: true }])
    // The previous instance wrote a timestamp ahead of the database clock.
    await db.execute(sql`update character_memories_fields set updated_at = updated_at + interval '1 hour'`)
    await service.push('owner', 'next', [paused])
    await service.push('owner', 'next', [{ key: '/b', baseRevision: 1, value: memory }])
    await service.push('owner', 'next', [{ key: '/b', baseRevision: 2, removed: true }])
    const target = { key: '/a', baseRevision: 0, value: { ...memory, mergedIds: ['b'] } }
    const result = await service.push('owner', 'last', [target])
    expect(result.document.fields).toEqual([{ key: '/a', revision: 1, value: target.value }])
  })

  it('accepts the removal of a memory', async () => {
    const service = createCharacterMemoryService(db)
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value: memory }])

    const result = await service.push('owner', 'card', [{ key: '/m', baseRevision: 1, removed: true }])

    expect(result.conflicts).toEqual([])
    expect(result.document.fields).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3954#discussion_r5059348064
  // ROOT CAUSE:
  // History compaction discarded the last pause before a separate merge arrived.
  // The store now checks a durable marker under the same lock as the merge.
  it('keeps a removed source paused after unrelated edits compact its last value', async () => {
    const service = createCharacterMemoryService(db)
    const source = { key: '/b', baseRevision: 0, value: { ...memory, disabled: true } }
    await service.push('owner', 'card', [source])
    await service.push('owner', 'card', [{ key: '/b', baseRevision: 1, removed: true }])
    for (let revision = 0; revision < 21; revision++) {
      await service.push('owner', 'card', [{
        key: '/other',
        baseRevision: revision === 0 ? 0 : revision + 2,
        value: { ...memory, updatedAt: revision },
      }])
    }
    expect(await service.snapshot('owner', 'card', 1)).toBeNull()
    const merged = { key: '/a', baseRevision: 0, value: { ...memory, mergedIds: ['b'] } }
    await expect(service.push('owner', 'next', [merged])).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.push('other', 'next', [merged])).conflicts).toEqual([])
    const paused = { ...merged, value: { ...merged.value, disabled: true } }
    expect((await service.push('owner', 'next', [paused])).conflicts).toEqual([])
    await service.erasures!.erase('owner', { ids: ['b'] })
    expect(await service.erasures!.list('owner')).toEqual(['a', 'b'])
    expect(await db.select().from(schema.characterMemoryPauses)).toEqual([])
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

  it('rejects a stale share after a pause and accepts a paused retry', async () => {
    const service = createCharacterMemoryService(db)
    const active = { key: '/m', baseRevision: 0, value: memory }
    const paused = { ...active, value: { ...memory, disabled: true } }
    await service.push('owner', 'card', [active])
    await service.push('owner', 'card', [{ ...paused, baseRevision: 1 }])

    await expect(service.push('owner', GENERAL_MEMORY_DOCUMENT_ID, [active])).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.list('owner')).documents.map(document => document.id)).toEqual(['card'])
    expect((await service.push('other', GENERAL_MEMORY_DOCUMENT_ID, [active])).conflicts).toEqual([])

    const shared = await service.push('owner', GENERAL_MEMORY_DOCUMENT_ID, [paused])
    expect(shared.document.fields).toEqual([{ key: '/m', revision: 1, value: paused.value }])
    await service.remove('owner', 'card', 2)
    const resumed = await service.push('owner', GENERAL_MEMORY_DOCUMENT_ID, [{ ...active, baseRevision: 1 }])
    expect(resumed.document.fields).toEqual([{ key: '/m', revision: 2, value: memory }])
  })

  it('allows a move after a manual resume and restores an active memory after card removal', async () => {
    const service = createCharacterMemoryService(db)
    const active = { key: '/m', baseRevision: 0, value: memory }
    await service.push('owner', 'card', [{ ...active, value: { ...memory, disabled: true } }])
    await service.push('owner', 'card', [{ ...active, baseRevision: 1 }])
    const moved = await service.push('owner', 'next', [active])
    expect(moved.document.fields).toEqual([{ key: '/m', revision: 1, value: memory }])
    await service.remove('owner', 'card', 2)
    await service.remove('owner', 'next', 1)
    const restored = await service.push('owner', 'next', [active])
    expect(restored.document.fields).toEqual([{ key: '/m', revision: 3, value: memory }])
  })

  it('ignores a historical pause when restoring an earlier card snapshot alongside a merge', async () => {
    const service = createCharacterMemoryService(db)
    const active = { key: '/m', baseRevision: 0, value: memory }
    await service.push('owner', 'card', [active])
    await service.push('owner', 'card', [{ ...active, baseRevision: 1, value: { ...memory, disabled: true } }])
    await service.remove('owner', 'card', 2)
    const merged = { key: '/a', baseRevision: 0, value: { ...memory, mergedIds: ['b'] } }
    const restored = await service.push('owner', 'card', [active, merged])
    expect(restored.conflicts).toEqual([])
    expect(restored.document.fields).toContainEqual({ key: '/m', revision: 4, value: memory })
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
    expect(listener).toHaveBeenCalledWith({ userId: 'owner', event: { fromCursor: 4, cursor: 7 } })
    expect(await service.erasures!.list('owner')).toEqual(['m'])
    expect((await service.snapshot('owner', 'card', 1))?.fields).toEqual([{ key: '/due', value: due }])
    expect(await service.snapshot('owner', GENERAL_MEMORY_DOCUMENT_ID, 1)).toBeNull()
    expect((await service.snapshot('other', 'card', 1))?.fields).toEqual([{ key: '/m', value: memory }])
    expect(await service.erasures!.list('other')).toEqual([])
    expect((await service.currentFields('owner', 'card')).map(row => row.key)).toEqual(['/due'])
  })

  it('accepts an atomic merge in either order and prevents an independent restore of the source', async () => {
    const service = createCharacterMemoryService(db)
    const original = { key: '/b', baseRevision: 0, value: memory }
    const target = { key: '/a', baseRevision: 0, value: { ...memory, mergedIds: ['b'] } }
    const removal = { key: '/b', baseRevision: 1, removed: true } as const
    await service.push('owner', 'card', [original])
    await expect(service.push('owner', 'other', [target])).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.push('owner', 'card', [target])).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.push('other', 'card', [target, original])).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.list('other')).documents).toEqual([])
    const result = await service.push('owner', 'card', [target, removal])
    expect(result.document.fields).toEqual([{ key: '/a', revision: 2, value: target.value }])
    expect(await service.push('owner', 'card', [removal, target])).toEqual(result)
    await expect(service.push('owner', 'card', [original])).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.push('owner', 'elsewhere', [{ ...original, value: { ...memory, disabled: true } }])).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.push('owner', 'elsewhere', [{ ...target, key: '/c' }])).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.push('owner', 'card', [{ ...target, baseRevision: 2, value: memory }])).rejects.toMatchObject({ statusCode: 409 })
  })

  it('keeps both fields when the target or source changes before a merge', async () => {
    const service = createCharacterMemoryService(db)
    const target = { key: '/a', baseRevision: 1, value: { ...memory, mergedIds: ['b'] } }
    const removal = { key: '/b', baseRevision: 1, removed: true } as const
    await service.push('owner', 'card', ['a', 'b'].map(id => ({ key: `/${id}`, baseRevision: 0, value: memory })))
    await service.push('owner', 'card', [{ key: '/a', baseRevision: 1, value: { ...memory, body: 'Updated' } }])
    await expect(service.push('owner', 'card', [removal, target])).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.list('owner')).documents[0].fields).toHaveLength(2)
    await service.push('owner', 'card', [{ key: '/b', baseRevision: 1, value: { ...memory, disabled: true } }])
    const current = { ...target, baseRevision: 2 }
    await expect(service.push('owner', 'card', [current, removal])).rejects.toMatchObject({ statusCode: 409 })
    const latest = { ...removal, baseRevision: 3 }
    await expect(service.push('owner', 'card', [current, latest])).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.list('owner')).documents[0].fields).toHaveLength(2)
    await service.push('owner', 'card', [latest])
    await expect(service.push('owner', 'card', [current])).rejects.toMatchObject({ statusCode: 409 })
    const paused = { ...current, value: { ...current.value, disabled: true } }
    expect((await service.push('owner', 'card', [paused])).document.fields[0].value).toEqual(paused.value)
    await expect(service.push('owner', 'other', [{ ...target, baseRevision: 0 }])).rejects.toMatchObject({ statusCode: 409 })
    expect((await service.push('owner', 'card', [{ ...target, baseRevision: 5 }])).document.fields[0].value).toEqual(target.value)
  })

  it('keeps the target paused when a merge adds a new member', async () => {
    const service = createCharacterMemoryService(db)
    const target = { key: '/a', baseRevision: 0, value: { ...memory, mergedIds: ['b'], disabled: true } }
    await service.push('owner', 'card', [target])
    const expanded = { key: '/a', baseRevision: 1, value: { ...memory, mergedIds: ['b', 'c'] } }
    await expect(service.push('owner', 'card', [expanded])).rejects.toMatchObject({ statusCode: 409 })
    const paused = { ...expanded, value: { ...expanded.value, disabled: true } }
    expect((await service.push('owner', 'card', [paused])).document.fields[0].value).toEqual(paused.value)
    await expect(service.push('owner', 'other', [{ key: '/b', baseRevision: 0, value: { ...memory, mergedIds: ['a', 'c'] } }])).rejects.toMatchObject({ statusCode: 409 })
  })

  it('erases all revisions of a merged fact across moves, stale edits and overlapping merges', async () => {
    const first = createCharacterMemoryService(db)
    const second = createCharacterMemoryService(db)
    const original = { key: '/a', baseRevision: 0, value: memory }
    await first.push('owner', 'card', [original, { ...original, key: '/unrelated' }])
    await first.push('owner', 'card', [{ key: '/a', baseRevision: 1, removed: true }])
    const merged = { ...memory, mergedIds: ['a'] }
    await first.push('owner', 'next', [{ key: '/b', baseRevision: 0, value: merged }])
    await second.push('owner', 'next', [{ key: '/b', baseRevision: 1, value: { ...merged, body: 'Edited' } }])
    await second.push('owner', 'next', [{ key: '/b', baseRevision: 2, removed: true }])
    await first.push('owner', 'general', [{ key: '/c', baseRevision: 0, value: { ...memory, mergedIds: ['d'] } }])
    await second.push('owner', 'general', [{ key: '/c', baseRevision: 1, value: { ...memory, mergedIds: ['a', 'b', 'd'] } }])
    await second.push('other', 'next', [{ key: '/b', baseRevision: 0, value: merged }])

    await first.erasures!.erase('owner', { ids: ['a'] })

    expect(await second.erasures!.list('owner')).toEqual(['a', 'b', 'c', 'd'])
    expect((await first.snapshot('owner', 'card', 1))?.fields).toEqual([{ key: '/unrelated', value: memory }])
    expect(await second.snapshot('owner', 'next', 1)).toBeNull()
    expect(await second.snapshot('owner', 'next', 2)).toBeNull()
    expect(await second.history('owner', 'general', { limit: 10 })).toEqual([])
    expect(await first.currentFields('other', 'next')).toHaveLength(1)
    await expect(second.push('owner', 'new', [{ ...original, key: '/c' }])).rejects.toMatchObject({ statusCode: 409 })
    await expect(second.push('owner', 'new', [{ ...original, key: '/copy', value: { ...memory, mergedIds: ['new', 'd'] } }])).rejects.toMatchObject({ statusCode: 409 })
    await second.erasures!.erase('other', { ids: ['b'] })
    expect(await first.erasures!.list('other')).toEqual(['a', 'b'])
  })

  it('keeps merge links after history pruning and ignores conflicting merges', async () => {
    const service = createCharacterMemoryService(db)
    const field = { key: '/m', baseRevision: 0, value: { ...memory, mergedIds: ['old'] } }
    await service.push('owner', 'card', [field])
    const rejected = await service.push('owner', 'card', [{ ...field, value: { ...memory, mergedIds: ['conflict'] } }])
    expect(rejected.conflicts).toEqual(['/m'])
    for (let revision = 1; revision <= 22; revision++)
      await service.push('owner', 'card', [{ key: '/m', baseRevision: revision, value: { ...field.value, updatedAt: revision } }])
    expect(await service.snapshot('owner', 'card', 1)).toBeNull()
    await service.erasures!.erase('owner', { ids: ['m'] })
    expect(await service.erasures!.list('owner')).toEqual(['m', 'old'])
  })

  it('rolls back merge removal, history deletion and markers when the feed write fails', async () => {
    const service = createCharacterMemoryService(db)
    const value = { ...memory, mergedIds: ['member'] }
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value }])
    const listener = vi.fn()
    service.onSyncPush(listener)
    await db.execute(sql`alter table account_changes add constraint fail_marker check (entity_id <> '')`)
    try {
      await expect(service.erasures!.erase('owner', { ids: ['member'] })).rejects.toThrow()
      expect(listener).not.toHaveBeenCalled()
      expect(await service.erasures!.list('owner')).toEqual([])
      expect((await service.snapshot('owner', 'card', 1))?.fields).toEqual([{ key: '/m', value }])
    }
    finally {
      await db.execute(sql`alter table account_changes drop constraint fail_marker`)
    }
    await service.erasures!.erase('owner', { ids: ['member'] })
    expect(await service.erasures!.list('owner')).toEqual(['m', 'member'])
    expect(listener).toHaveBeenCalledWith({ userId: 'owner', event: { fromCursor: 1, cursor: 3 } })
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
    const value = { ...memory, mergedIds: ['a'], disabled: true }
    await service.push('owner', 'card', [{ key: '/m', baseRevision: 0, value }])
    expect(await db.select().from(schema.characterMemoryPauses)).toEqual([{ ownerId: 'owner', key: '/m' }])
    await service.erasures!.erase('owner', { ids: ['offline'] })

    await service.deleteAllForUser('owner')

    expect(await db.select().from(schema.characterMemoryFields)).toEqual([])
    expect(await db.select().from(schema.characterMemoryMerges)).toEqual([])
    expect(await db.select().from(schema.characterMemoryErasures)).toEqual([])
    expect(await db.select().from(schema.characterMemoryPauses)).toEqual([])
    expect((await service.list('owner')).documents[0]?.deletedAt).not.toBeNull()
  })
})
