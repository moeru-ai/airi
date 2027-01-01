import type { Database } from '../../libs/db'

import { ApiError } from '@proj-airi/backend-shared/http'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createCharacterCardService } from './character-cards'
import { createMarketCardService, marketCardDocumentId } from './market-cards'

import * as schema from '../../schemas'

describe('marketCardService', () => {
  let db: Database
  let cards: ReturnType<typeof createCharacterCardService>
  let market: ReturnType<typeof createMarketCardService>

  beforeEach(async () => {
    db = await mockDB(schema)
    cards = createCharacterCardService(db)
    market = createMarketCardService(db, cards)
  })

  async function cardOf(ownerId: string, itemId: string) {
    const { documents } = await cards.list(ownerId)
    const document = documents.find(candidate => candidate.id === marketCardDocumentId(itemId))
    return document && { deleted: document.deletedAt !== null, fields: Object.fromEntries(document.fields.map(field => [field.key, field.value])) }
  }

  function acquire(eventId: string, version: number, card: Record<string, unknown>, userId = 'user-1') {
    return market.receiveAcquisition({ eventId, userId, itemId: 'iru', version, content: { card } })
  }

  it('writes the acquired card into the account with its source', async () => {
    expect(await acquire('event-1', 1, { name: 'Iru', description: 'Calm', extensions: { airi: { agents: {} } } })).toBe(true)

    expect(await cardOf('user-1', 'iru')).toEqual({
      deleted: false,
      fields: {
        '/name': 'Iru',
        '/description': 'Calm',
        '/extensions/airi/agents': {},
        '/extensions/airi/market': { itemId: 'iru', version: 1 },
      },
    })
    const [row] = await db.select().from(schema.characterCards)
    expect(row).toMatchObject({ marketItemId: 'iru', marketEventId: 'event-1' })
  })

  it('ignores a source that the author put into the card', async () => {
    await acquire('event-1', 1, { name: 'Iru', extensions: { airi: { market: { itemId: 'other', version: 9 } } } })

    expect((await cardOf('user-1', 'iru'))?.fields['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 1 })
  })

  it('changes nothing on a second delivery of the same event, even after an edit', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    const before = await cardOf('user-1', 'iru')
    await cards.push('user-1', marketCardDocumentId('iru'), [{ key: '/name', baseRevision: 1, value: 'My Iru' }])

    await acquire('event-1', 1, { name: 'Iru' })

    expect((await cardOf('user-1', 'iru'))?.fields['/name']).toBe('My Iru')
    expect(before?.fields['/name']).toBe('Iru')
  })

  it('restores a deleted card when the user gets the item again', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    const { documents } = await cards.list('user-1')
    await cards.remove('user-1', marketCardDocumentId('iru'), documents[0].revision)
    expect((await cardOf('user-1', 'iru'))?.deleted).toBe(true)

    await acquire('event-2', 1, { name: 'Iru' })

    expect(await cardOf('user-1', 'iru')).toMatchObject({ deleted: false, fields: { '/name': 'Iru' } })
  })

  it('only tells cards about a new version, and leaves edited cards as they are', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    await acquire('event-2', 1, { name: 'Iru' }, 'user-2')
    await cards.push('user-2', marketCardDocumentId('iru'), [{ key: '/name', baseRevision: 1, value: 'My Iru' }])

    await market.receiveUpdate({ itemId: 'iru', version: 2 })
    await market.receiveUpdate({ itemId: 'iru', version: 2 })

    expect(await cardOf('user-1', 'iru')).toEqual({ deleted: false, fields: { '/name': 'Iru', '/extensions/airi/market': { itemId: 'iru', version: 1, latestVersion: 2 } } })
    expect(await cardOf('user-2', 'iru')).toEqual({ deleted: false, fields: { '/name': 'My Iru', '/extensions/airi/market': { itemId: 'iru', version: 1, latestVersion: 2 } } })
    const { documents } = await cards.list('user-1')
    // The second run wrote nothing.
    expect(documents[0].revision).toBe(2)
  })

  it('keeps a deleted card deleted when the item updates', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    const { documents } = await cards.list('user-1')
    await cards.remove('user-1', marketCardDocumentId('iru'), documents[0].revision)

    await market.receiveUpdate({ itemId: 'iru', version: 2 })

    expect(await cardOf('user-1', 'iru')).toEqual({ deleted: true, fields: {} })
  })

  it('replaces the card with the new version when the user updates, and drops the notice', async () => {
    await acquire('event-1', 1, { name: 'Iru', scenario: 'Old' })
    await market.receiveUpdate({ itemId: 'iru', version: 2 })

    await acquire('event-2', 2, { name: 'Iru', description: 'New' })

    expect(await cardOf('user-1', 'iru')).toEqual({
      deleted: false,
      fields: { '/name': 'Iru', '/description': 'New', '/extensions/airi/market': { itemId: 'iru', version: 2 } },
    })
  })

  it('keeps the notice of a version newer than a late acquisition', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    await market.receiveUpdate({ itemId: 'iru', version: 3 })

    await acquire('event-2', 2, { name: 'Iru' })

    expect((await cardOf('user-1', 'iru'))?.fields['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 2, latestVersion: 3 })
  })

  it('reads every page of the cards of an item', async () => {
    const owners = Array.from({ length: 205 }, (_, index) => `user-${String(index).padStart(3, '0')}`)
    for (const owner of owners)
      await acquire(`event-${owner}`, 1, { name: 'Iru' }, owner)

    await market.receiveUpdate({ itemId: 'iru', version: 2 })

    const last = await cardOf(owners.at(-1)!, 'iru')
    expect(last?.fields['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 1, latestVersion: 2 })
  }, 60_000)

  it('ignores a late redelivery of an older version', async () => {
    await acquire('event-1', 1, { name: 'Iru', scenario: 'Old' })
    await acquire('event-2', 2, { name: 'Iru', description: 'New' })

    await acquire('event-1', 1, { name: 'Iru', scenario: 'Old' })

    expect(await cardOf('user-1', 'iru')).toEqual({
      deleted: false,
      fields: { '/name': 'Iru', '/description': 'New', '/extensions/airi/market': { itemId: 'iru', version: 2 } },
    })
  })

  it('refuses a new card for an account at its card limit', async () => {
    for (let index = 0; index < 200; index++)
      await cards.push('user-1', `card-${index}`, [{ key: '/name', baseRevision: 0, value: `Card ${index}` }])

    await expect(acquire('event-1', 1, { name: 'Iru' })).rejects.toMatchObject({ errorCode: 'STORAGE_LIMIT_EXCEEDED' })
    expect(await cardOf('user-1', 'iru')).toBeUndefined()
  }, 60_000)

  it('tells the other accounts about a new version when one account cannot take it', async () => {
    await acquire('event-1', 1, { name: 'Iru' }, 'user-a')
    await acquire('event-2', 1, { name: 'Iru' }, 'user-b')
    const failing = createMarketCardService(db, {
      ...cards,
      changeInTransaction: async (tx, ownerId, documentId, change) => {
        if (ownerId === 'user-a')
          throw new ApiError(413, 'STORAGE_LIMIT_EXCEEDED', 'Storage limit reached')
        return cards.changeInTransaction(tx, ownerId, documentId, change)
      },
    })

    await failing.receiveUpdate({ itemId: 'iru', version: 2 })

    expect((await cardOf('user-b', 'iru'))?.fields['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 1, latestVersion: 2 })
  })

  async function fieldsOf(ownerId: string, documentId: string) {
    const { documents } = await cards.list(ownerId)
    const document = documents.find(candidate => candidate.id === documentId)
    return document && Object.fromEntries(document.fields.map(field => [field.key, field.value]))
  }

  // A device keeps the random id of its starter card and writes only the source of the market default character.
  function writeStarterCard(documentId: string, name = 'Iru') {
    return cards.push('user-1', documentId, [
      { key: '/name', baseRevision: 0, value: name },
      { key: '/extensions/airi/market', baseRevision: 0, value: { itemId: 'iru', version: 1 } },
    ])
  }

  it('tells a card that a device wrote from the market default character about a new version', async () => {
    await writeStarterCard('starter-1')

    await market.receiveUpdate({ itemId: 'iru', version: 2 })

    expect((await fieldsOf('user-1', 'starter-1'))?.['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 1, latestVersion: 2 })
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/4022
  it('writes the card that a device wrote from the market default character and adds no second card', async () => {
    await writeStarterCard('starter-1', 'My Iru')

    await acquire('event-1', 2, { name: 'Iru', description: 'New' })

    const { documents } = await cards.list('user-1')
    expect(documents.map(document => document.id)).toEqual(['starter-1'])
    expect(await fieldsOf('user-1', 'starter-1')).toEqual({ '/name': 'Iru', '/description': 'New', '/extensions/airi/market': { itemId: 'iru', version: 2 } })
    // A second delivery finds its event on that card.
    await acquire('event-1', 2, { name: 'Iru', description: 'New' })
    expect((await cards.list('user-1')).documents.map(document => document.revision)).toEqual([documents[0].revision])
  })

  it('writes the server card of the item when the account has several live cards of it', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    // A device that used the default character before sign-in uploads it as its own card. Its id sorts first.
    await writeStarterCard('a-starter')

    await acquire('event-2', 2, { name: 'Iru', description: 'New' })

    expect((await cardOf('user-1', 'iru'))?.fields['/description']).toBe('New')
    expect((await fieldsOf('user-1', 'a-starter'))?.['/description']).toBeUndefined()
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/4022
  it('tells only the card that getting the item writes about a new version', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    await writeStarterCard('a-starter')

    await market.receiveUpdate({ itemId: 'iru', version: 2 })

    expect((await cardOf('user-1', 'iru'))?.fields['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 1, latestVersion: 2 })
    expect((await fieldsOf('user-1', 'a-starter'))?.['/extensions/airi/market']).toEqual({ itemId: 'iru', version: 1 })
  })

  it('changes nothing on a second delivery after the card changed its source', async () => {
    await acquire('event-1', 1, { name: 'Iru' })
    const { documents } = await cards.list('user-1')
    const source = documents[0].fields.find(field => field.key === '/extensions/airi/market')!
    await cards.push('user-1', marketCardDocumentId('iru'), [{ key: '/extensions/airi/market', baseRevision: source.revision, value: { itemId: 'other', version: 1 } }])

    await acquire('event-1', 1, { name: 'Iru' })

    expect((await cards.list('user-1')).documents.map(document => document.id)).toEqual([marketCardDocumentId('iru')])
    expect((await cardOf('user-1', 'iru'))?.fields['/extensions/airi/market']).toEqual({ itemId: 'other', version: 1 })
  })

  it('makes the server card when the card that a device wrote was deleted', async () => {
    await writeStarterCard('starter-1')
    const { documents } = await cards.list('user-1')
    await cards.remove('user-1', 'starter-1', documents[0].revision)

    await acquire('event-1', 1, { name: 'Iru' })

    expect(await cardOf('user-1', 'iru')).toMatchObject({ deleted: false, fields: { '/name': 'Iru' } })
    expect((await cards.list('user-1')).documents.find(document => document.id === 'starter-1')?.deletedAt).not.toBeNull()
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/4024
  it('makes the server card when the card that a device wrote is deleted after the acquisition picked it', async () => {
    await writeStarterCard('starter-1')
    // A deletion takes no account lock. This one commits after the acquisition picked the card and before the
    // acquisition locks it, as on another replica.
    let deleted = false
    const racing = createMarketCardService(db, {
      ...cards,
      changeInTransaction: async (tx, ownerId, documentId, change) => {
        if (documentId === 'starter-1' && !deleted) {
          deleted = true
          const [document] = await tx.select().from(schema.characterCards)
            .where(and(eq(schema.characterCards.ownerId, ownerId), eq(schema.characterCards.documentId, documentId)))
          const revision = document.revision + 1
          const now = new Date()
          const fields = await tx.select({ key: schema.characterCardFields.key }).from(schema.characterCardFields)
            .where(and(eq(schema.characterCardFields.ownerId, ownerId), eq(schema.characterCardFields.documentId, documentId)))
          await tx.insert(schema.characterCardFields)
            .values(fields.map(({ key }) => ({ ownerId, documentId, key, value: null, secret: false, revision, updatedAt: now })))
          await tx.update(schema.characterCards)
            .set({ revision, updatedAt: now, deletedAt: now })
            .where(and(eq(schema.characterCards.ownerId, ownerId), eq(schema.characterCards.documentId, documentId)))
        }
        return cards.changeInTransaction(tx, ownerId, documentId, change)
      },
    })
    const acquireRacing = () => racing.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', itemId: 'iru', version: 2, content: { card: { name: 'Iru', description: 'New' } } })

    expect(await acquireRacing()).toBe(true)

    expect(deleted).toBe(true)
    expect(await cardOf('user-1', 'iru')).toEqual({
      deleted: false,
      fields: { '/name': 'Iru', '/description': 'New', '/extensions/airi/market': { itemId: 'iru', version: 2 } },
    })
    const starter = (await cards.list('user-1')).documents.find(document => document.id === 'starter-1')
    expect(starter).toMatchObject({ fields: [] })
    expect(starter?.deletedAt).not.toBeNull()
    const [written] = await db.select().from(schema.characterCards).where(eq(schema.characterCards.documentId, marketCardDocumentId('iru')))
    expect(written.marketEventId).toBe('event-1')

    // A second delivery finds its event on the server card and writes nothing.
    const revisions = (await cards.list('user-1')).documents.map(document => [document.id, document.revision])
    expect(await acquireRacing()).toBe(true)
    expect((await cards.list('user-1')).documents.map(document => [document.id, document.revision])).toEqual(revisions)
  })

  it('returns false for content without a card', async () => {
    expect(await market.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', itemId: 'iru', version: 1, content: {} })).toBe(false)
    expect(await db.select().from(schema.characterCards)).toEqual([])
  })
})
