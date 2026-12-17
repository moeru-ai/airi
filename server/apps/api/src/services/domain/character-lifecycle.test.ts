import type { Database } from '../../libs/db'

import { user as authUsers } from '@proj-airi/auth-shared'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createCharacterCardService } from './character-cards'
import { createCharacterLifecycleService } from './character-lifecycle'
import { createCharacterMemoryService } from './character-memories'
import { createChatService } from './chats'

import * as schema from '../../schemas'

describe('character lifecycle', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB({ ...schema, user: authUsers })
  })

  function services() {
    const cards = createCharacterCardService(db)
    const memories = createCharacterMemoryService(db)
    const chats = createChatService(db)
    return { cards, memories, chats, lifecycle: createCharacterLifecycleService(db, cards, memories, chats) }
  }

  const memoryOf = (id: string, body: string) => ({ key: `/${id}`, baseRevision: 0, value: { description: '', body, date: '2026-12-01', updatedAt: 1 } })

  it('deletes the card, its memories, and its chats in one step, and restores them together', async () => {
    const { cards, memories, chats, lifecycle } = services()
    await cards.push('owner', 'luna', [{ key: '/name', baseRevision: 0, value: 'Luna' }])
    await memories.push('owner', 'luna', [memoryOf('m1', 'Likes tea')])
    await chats.batchWriteChats('owner', [
      { id: 'with-luna', characterId: 'luna', messages: [{ id: 'msg-1', role: 'user', content: 'Hi' }] },
      { id: 'with-other', characterId: 'other', messages: [] },
      { id: 'deleted-before', characterId: 'luna', messages: [] },
    ])
    await chats.batchWriteChats('owner', [{ id: 'deleted-before', deleted: true, messages: [] }])

    await lifecycle.deleteCharacter('owner', 'luna', 1)

    const listed = await cards.list('owner')
    expect(listed.documents[0]).toMatchObject({ id: 'luna', fields: [] })
    expect(listed.documents[0].deletedAt).not.toBeNull()
    expect((await memories.list('owner')).documents[0].deletedAt).not.toBeNull()
    const rows = await db.select().from(schema.chats)
    const deletedOf = (id: string) => rows.find(row => row.id === id)!.deletedAt !== null
    expect([deletedOf('with-luna'), deletedOf('with-other'), deletedOf('deleted-before')]).toEqual([true, false, true])

    expect(await lifecycle.restoreCharacter('owner', 'luna')).toBe(true)

    const restored = (await cards.list('owner')).documents[0]
    expect(restored).toMatchObject({ id: 'luna', deletedAt: null, fields: [{ key: '/name', value: 'Luna' }] })
    expect((await memories.list('owner')).documents[0].fields.map(field => field.key)).toEqual(['/m1'])
    const after = await db.select().from(schema.chats)
    // A chat that the user deleted alone stays deleted.
    expect(after.filter(row => row.deletedAt === null).map(row => row.id).sort()).toEqual(['with-luna', 'with-other'])
  })

  it('deletes nothing when another device changed the card after the revision of the deletion', async () => {
    const { cards, chats, lifecycle } = services()
    await cards.push('owner', 'luna', [{ key: '/name', baseRevision: 0, value: 'Luna' }])
    await cards.push('owner', 'luna', [{ key: '/name', baseRevision: 1, value: 'Luna 2' }])
    await chats.batchWriteChats('owner', [{ id: 'with-luna', characterId: 'luna', messages: [] }])

    await expect(lifecycle.deleteCharacter('owner', 'luna', 1)).rejects.toMatchObject({ statusCode: 409 })

    expect((await cards.list('owner')).documents[0].deletedAt).toBeNull()
    const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'with-luna'))
    expect(chat.deletedAt).toBeNull()
  })

  it('reports false for a card that is not deleted', async () => {
    const { cards, lifecycle } = services()
    await cards.push('owner', 'luna', [{ key: '/name', baseRevision: 0, value: 'Luna' }])
    expect(await lifecycle.restoreCharacter('owner', 'luna')).toBe(false)
    expect(await lifecycle.restoreCharacter('owner', 'missing')).toBe(false)
  })
})
