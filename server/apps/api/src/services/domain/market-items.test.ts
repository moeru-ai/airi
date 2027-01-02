import type { Database } from '../../libs/db'
import type { ObjectStore } from '../adapters/object-store'
import type { MarketAcquisition, MarketFile, MarketRequirement } from './market-items'

import { ApiError } from '@proj-airi/backend-shared/http'
import { decodeAccountId } from '@proj-airi/server-sdk-shared/v2'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createAccountVoiceService, createVoiceMarketHome } from './account-documents'
import { createAccountFileService } from './account-files'
import { createCharacterCardMarketHome, createCharacterCardService } from './character-cards'
import { createDisplayModelService } from './display-models'
import { createMarketItemService } from './market-items'
import { createUploadSessionService } from './upload-sessions'

import * as schema from '../../schemas'

const SOURCE = '/extensions/airi/market'

const store = {
  async createUploadTarget(input: { Key?: string }) {
    return { url: `https://store.test/${input.Key}`, headers: {} }
  },
  async createDownloadUrl(key: string) {
    return `https://store.test/${key}?download`
  },
} as unknown as ObjectStore

const FILE_LIMITS = {
  quotaBytes: 100,
  maxFileBytes: { 'background': 100, 'backdrop': 100, 'sticker': 100, 'mmd-motion': 100 },
}

function marketFile(name: string, overrides: Partial<MarketFile> = {}): MarketFile {
  return { url: `https://market.example.com/v1/market/files/${name}`, sha256: name.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a'), byteSize: 1000, contentType: 'image/png', ...overrides }
}

describe('marketItemService', () => {
  let db: Database
  let cards: ReturnType<typeof createCharacterCardService>
  let voices: ReturnType<typeof createAccountVoiceService>
  let models: ReturnType<typeof createDisplayModelService>
  let files: ReturnType<typeof createAccountFileService>
  let market: ReturnType<typeof createMarketItemService>

  function createMarket(cardStore = cards) {
    return createMarketItemService(db, {
      character: createCharacterCardMarketHome(db, cardStore),
      model: models.marketHome(),
      background: files.marketHome(),
      voice: createVoiceMarketHome(db, voices),
    })
  }

  beforeEach(async () => {
    db = await mockDB(schema)
    cards = createCharacterCardService(db)
    voices = createAccountVoiceService(db)
    models = createDisplayModelService(db, store, createUploadSessionService(store), { maxFileBytes: 100, quotaBytes: 100 })
    files = createAccountFileService(db, store, createUploadSessionService(store), async () => FILE_LIMITS)
    market = createMarket()
  })

  function fieldsOf(document: { fields: { key: string, value: unknown }[] }) {
    return Object.fromEntries(document.fields.map(field => [field.key, field.value]))
  }

  /** The cards of the item in the account, deleted cards too, in id order. */
  async function cardsOf(ownerId: string, itemId = 'iru') {
    const rows = await db.select({ id: schema.characterCards.documentId })
      .from(schema.characterCards)
      .where(and(eq(schema.characterCards.ownerId, ownerId), eq(schema.characterCards.marketItemId, itemId)))
    const { documents } = await cards.list(ownerId)
    const ids = new Set(rows.map(row => row.id))
    return documents.filter(document => ids.has(document.id) || document.deletedAt !== null).sort((a, b) => a.id.localeCompare(b.id))
  }

  async function liveCardOf(ownerId: string, itemId = 'iru') {
    const live = (await cardsOf(ownerId, itemId)).filter(document => document.deletedAt === null)
    return live[0] && { id: live[0].id, fields: fieldsOf(live[0]) }
  }

  function acquireCard(eventId: string, version: number, card: Record<string, unknown>, userId = 'user-1') {
    return market.receiveAcquisition({ eventId, userId, itemId: 'iru', kind: 'character', version, content: { card } })
  }

  describe('character cards', () => {
    it('writes the acquired card with a random id and its source', async () => {
      expect(await acquireCard('event-1', 1, { name: 'Iru', description: 'Calm', extensions: { airi: { agents: {} } } })).toBe(true)

      const card = await liveCardOf('user-1')
      expect(card?.fields).toEqual({
        '/name': 'Iru',
        '/description': 'Calm',
        '/extensions/airi/agents': {},
        [SOURCE]: { itemId: 'iru', version: 1 },
      })
      expect(card?.id).not.toContain('iru')
      const [row] = await db.select().from(schema.characterCards)
      expect(row).toMatchObject({ documentId: card?.id, marketItemId: 'iru', marketEventId: 'event-1' })
    })

    it('keeps the usage terms of the version in the source of the card', async () => {
      const terms = { redistribution: false, modification: 'personal', commercialUse: false, attribution: true } as const
      expect(await market.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', itemId: 'iru', kind: 'character', version: 1, content: { card: { name: 'Iru' } }, terms })).toBe(true)

      expect((await liveCardOf('user-1'))?.fields[SOURCE]).toEqual({ itemId: 'iru', version: 1, terms })
    })

    it('ignores a source that the author put into the card', async () => {
      await acquireCard('event-1', 1, { name: 'Iru', extensions: { airi: { market: { itemId: 'other', version: 9 } } } })

      expect((await liveCardOf('user-1'))?.fields[SOURCE]).toEqual({ itemId: 'iru', version: 1 })
    })

    it('changes nothing on a second delivery of the same event, even after an edit', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' })
      const card = await liveCardOf('user-1')
      await cards.push('user-1', card!.id, [{ key: '/name', baseRevision: 1, value: 'My Iru' }])

      await acquireCard('event-1', 1, { name: 'Iru' })

      expect((await liveCardOf('user-1'))?.fields['/name']).toBe('My Iru')
      expect(await cardsOf('user-1')).toHaveLength(1)
    })

    it('adds a new card when the user gets the item again after a deletion, and keeps the deletion', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' })
      const [deleted] = await cardsOf('user-1')
      await cards.remove('user-1', deleted.id, deleted.revision)

      await acquireCard('event-2', 1, { name: 'Iru' })

      const card = await liveCardOf('user-1')
      expect(card).toMatchObject({ fields: { '/name': 'Iru' } })
      expect(card?.id).not.toBe(deleted.id)
      expect((await cards.list('user-1')).documents.find(document => document.id === deleted.id)?.deletedAt).not.toBeNull()
    })

    it('still finds and writes a card with an id from the old `market-<itemId>` rule', async () => {
      await cards.push('user-1', 'market-iru', [
        { key: '/name', baseRevision: 0, value: 'Iru' },
        { key: SOURCE, baseRevision: 0, value: { itemId: 'iru', version: 1 } },
      ])

      await market.receiveUpdate({ itemId: 'iru', version: 2 })
      await acquireCard('event-1', 2, { name: 'Iru', description: 'New' })

      expect(await liveCardOf('user-1')).toEqual({ id: 'market-iru', fields: { '/name': 'Iru', '/description': 'New', [SOURCE]: { itemId: 'iru', version: 2 } } })
    })

    it('only tells cards about a new version, and leaves edited cards as they are', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' })
      await acquireCard('event-2', 1, { name: 'Iru' }, 'user-2')
      const other = await liveCardOf('user-2')
      await cards.push('user-2', other!.id, [{ key: '/name', baseRevision: 1, value: 'My Iru' }])

      await market.receiveUpdate({ itemId: 'iru', kind: 'character', version: 2 })
      await market.receiveUpdate({ itemId: 'iru', kind: 'character', version: 2 })

      expect((await liveCardOf('user-1'))?.fields).toEqual({ '/name': 'Iru', [SOURCE]: { itemId: 'iru', version: 1, latestVersion: 2 } })
      expect((await liveCardOf('user-2'))?.fields).toEqual({ '/name': 'My Iru', [SOURCE]: { itemId: 'iru', version: 1, latestVersion: 2 } })
      // The second run wrote nothing.
      expect((await cardsOf('user-1'))[0].revision).toBe(2)
    })

    it('keeps a deleted card deleted when the item updates', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' })
      const [card] = await cardsOf('user-1')
      await cards.remove('user-1', card.id, card.revision)

      await market.receiveUpdate({ itemId: 'iru', version: 2 })

      expect(await cardsOf('user-1')).toMatchObject([{ id: card.id, fields: [] }])
    })

    it('replaces the card with the new version when the user updates, and drops the notice', async () => {
      await acquireCard('event-1', 1, { name: 'Iru', scenario: 'Old' })
      await market.receiveUpdate({ itemId: 'iru', version: 2 })

      await acquireCard('event-2', 2, { name: 'Iru', description: 'New' })

      expect((await liveCardOf('user-1'))?.fields).toEqual({ '/name': 'Iru', '/description': 'New', [SOURCE]: { itemId: 'iru', version: 2 } })
    })

    it('keeps the notice of a version newer than a late acquisition', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' })
      await market.receiveUpdate({ itemId: 'iru', version: 3 })

      await acquireCard('event-2', 2, { name: 'Iru' })

      expect((await liveCardOf('user-1'))?.fields[SOURCE]).toEqual({ itemId: 'iru', version: 2, latestVersion: 3 })
    })

    it('reads every page of the cards of an item', async () => {
      const owners = Array.from({ length: 205 }, (_, index) => `user-${String(index).padStart(3, '0')}`)
      for (const owner of owners)
        await acquireCard(`event-${owner}`, 1, { name: 'Iru' }, owner)

      await market.receiveUpdate({ itemId: 'iru', version: 2 })

      expect((await liveCardOf(owners.at(-1)!))?.fields[SOURCE]).toEqual({ itemId: 'iru', version: 1, latestVersion: 2 })
    }, 60_000)

    it('ignores a late redelivery of an older version', async () => {
      await acquireCard('event-1', 1, { name: 'Iru', scenario: 'Old' })
      await acquireCard('event-2', 2, { name: 'Iru', description: 'New' })

      await acquireCard('event-1', 1, { name: 'Iru', scenario: 'Old' })

      expect((await liveCardOf('user-1'))?.fields).toEqual({ '/name': 'Iru', '/description': 'New', [SOURCE]: { itemId: 'iru', version: 2 } })
    })

    it('refuses a new card for an account at its card limit', async () => {
      for (let index = 0; index < 200; index++)
        await cards.push('user-1', `card-${index}`, [{ key: '/name', baseRevision: 0, value: `Card ${index}` }])

      await expect(acquireCard('event-1', 1, { name: 'Iru' })).rejects.toMatchObject({ errorCode: 'STORAGE_LIMIT_EXCEEDED' })
      expect(await liveCardOf('user-1')).toBeUndefined()
    }, 60_000)

    it('tells the other accounts about a new version when one account cannot take it', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' }, 'user-a')
      await acquireCard('event-2', 1, { name: 'Iru' }, 'user-b')
      const failing = createMarket({
        ...cards,
        changeInTransaction: async (tx, ownerId, documentId, change) => {
          if (ownerId === 'user-a')
            throw new ApiError(413, 'STORAGE_LIMIT_EXCEEDED', 'Storage limit reached')
          return cards.changeInTransaction(tx, ownerId, documentId, change)
        },
      })

      await failing.receiveUpdate({ itemId: 'iru', version: 2 })

      expect((await liveCardOf('user-b'))?.fields[SOURCE]).toEqual({ itemId: 'iru', version: 1, latestVersion: 2 })
    })

    // A device keeps the random id of its starter card and writes only the source of the market default character.
    function writeStarterCard(documentId: string, name = 'Iru') {
      return cards.push('user-1', documentId, [
        { key: '/name', baseRevision: 0, value: name },
        { key: SOURCE, baseRevision: 0, value: { itemId: 'iru', version: 1 } },
      ])
    }

    it('writes the card that a device wrote from the market default character and adds no second card', async () => {
      await writeStarterCard('starter-1', 'My Iru')

      await acquireCard('event-1', 2, { name: 'Iru', description: 'New' })

      expect(await liveCardOf('user-1')).toEqual({ id: 'starter-1', fields: { '/name': 'Iru', '/description': 'New', [SOURCE]: { itemId: 'iru', version: 2 } } })
      const revision = (await cardsOf('user-1'))[0].revision
      // A second delivery finds its event on that card.
      await acquireCard('event-1', 2, { name: 'Iru', description: 'New' })
      expect((await cardsOf('user-1')).map(document => document.revision)).toEqual([revision])
    })

    it('writes and tells only the first card in id order when the account has several live cards of the item', async () => {
      await writeStarterCard('b-starter')
      await writeStarterCard('a-starter')

      await market.receiveUpdate({ itemId: 'iru', version: 2 })
      await acquireCard('event-1', 2, { name: 'Iru', description: 'New' })

      const [first, second] = await cardsOf('user-1')
      expect([first.id, fieldsOf(first)['/description']]).toEqual(['a-starter', 'New'])
      expect(fieldsOf(second)).toEqual({ '/name': 'Iru', [SOURCE]: { itemId: 'iru', version: 1 } })
    })

    it('changes nothing on a second delivery after the card changed its source', async () => {
      await acquireCard('event-1', 1, { name: 'Iru' })
      const [card] = await cardsOf('user-1')
      const source = card.fields.find(field => field.key === SOURCE)!
      await cards.push('user-1', card.id, [{ key: SOURCE, baseRevision: source.revision, value: { itemId: 'other', version: 1 } }])

      await acquireCard('event-1', 1, { name: 'Iru' })

      expect((await cards.list('user-1')).documents.map(document => document.id)).toEqual([card.id])
      expect(await liveCardOf('user-1')).toBeUndefined()
    })

    it('adds a new card when the card that the acquisition picked is deleted before its lock', async () => {
      await writeStarterCard('starter-1')
      // A deletion takes no account lock. This one commits after the acquisition picked the card and before the
      // acquisition locks it, as on another replica.
      let deleted = false
      const racing = createMarket({
        ...cards,
        changeInTransaction: async (tx, ownerId, documentId, change) => {
          if (documentId === 'starter-1' && !deleted) {
            deleted = true
            const [document] = await tx.select().from(schema.characterCards).where(and(eq(schema.characterCards.ownerId, ownerId), eq(schema.characterCards.documentId, documentId)))
            const revision = document.revision + 1
            const now = new Date()
            const stored = await tx.select({ key: schema.characterCardFields.key }).from(schema.characterCardFields).where(and(eq(schema.characterCardFields.ownerId, ownerId), eq(schema.characterCardFields.documentId, documentId)))
            await tx.insert(schema.characterCardFields)
              .values(stored.map(({ key }) => ({ ownerId, documentId, key, value: null, secret: false, revision, updatedAt: now })))
            await tx.update(schema.characterCards)
              .set({ revision, updatedAt: now, deletedAt: now })
              .where(and(eq(schema.characterCards.ownerId, ownerId), eq(schema.characterCards.documentId, documentId)))
          }
          return cards.changeInTransaction(tx, ownerId, documentId, change)
        },
      })
      const acquireRacing = () => racing.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', itemId: 'iru', kind: 'character', version: 2, content: { card: { name: 'Iru', description: 'New' } } })

      expect(await acquireRacing()).toBe(true)

      expect(deleted).toBe(true)
      const card = await liveCardOf('user-1')
      expect(card?.fields).toEqual({ '/name': 'Iru', '/description': 'New', [SOURCE]: { itemId: 'iru', version: 2 } })
      expect(card?.id).not.toBe('starter-1')
      const [written] = await db.select().from(schema.characterCards).where(eq(schema.characterCards.documentId, card!.id))
      expect(written.marketEventId).toBe('event-1')

      // A second delivery finds its event on the new card and writes nothing.
      const revisions = (await cards.list('user-1')).documents.map(document => [document.id, document.revision])
      expect(await acquireRacing()).toBe(true)
      expect((await cards.list('user-1')).documents.map(document => [document.id, document.revision])).toEqual(revisions)
    })

    it('returns false for content without a card', async () => {
      expect(await market.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', itemId: 'iru', kind: 'character', version: 1, content: {} })).toBe(false)
      expect(await db.select().from(schema.characterCards)).toEqual([])
    })
  })

  describe('voices', () => {
    function acquireVoice(eventId: string, version: number, content: Record<string, unknown>, title = 'Calm Voice') {
      return market.receiveAcquisition({ eventId, userId: 'user-1', itemId: 'calm', kind: 'voice', version, title, content })
    }

    async function voiceFields() {
      const { documents } = await voices.list('user-1')
      return documents.filter(document => document.deletedAt === null).map(document => ({ id: document.id, fields: fieldsOf(document) }))
    }

    it('writes a voice document, and a newer version keeps the name that the user gave', async () => {
      const samples = [{ label: 'Listen', url: 'https://market.example.com/v1/audio/voice-samples/calm' }]
      expect(await acquireVoice('event-1', 1, { provider: 'azure', voiceId: 'calm-1', samples, languages: ['en'] })).toBe(true)
      const [voice] = await voiceFields()
      expect(voice.fields).toEqual({ '/voice': { provider: 'azure', voiceId: 'calm-1' }, '/name': 'Calm Voice', '/samples': samples, [SOURCE]: { itemId: 'calm', version: 1 } })
      await voices.push('user-1', voice.id, [{ key: '/name', baseRevision: 1, value: 'Bedtime' }])

      await market.receiveUpdate({ itemId: 'calm', kind: 'voice', version: 2 })
      expect((await voiceFields())[0].fields[SOURCE]).toEqual({ itemId: 'calm', version: 1, latestVersion: 2 })
      await acquireVoice('event-2', 2, { provider: 'azure', voiceId: 'calm-2', rate: 1.1 })

      expect(await voiceFields()).toEqual([{ id: voice.id, fields: { '/voice': { provider: 'azure', voiceId: 'calm-2', rate: 1.1 }, '/name': 'Bedtime', '/samples': [], [SOURCE]: { itemId: 'calm', version: 2 } } }])
    })

    it('returns false for a voice without a provider or a title', async () => {
      expect(await acquireVoice('event-1', 1, { voiceId: 'calm-1' })).toBe(false)
      expect(await market.receiveAcquisition({ eventId: 'event-2', userId: 'user-1', itemId: 'calm', kind: 'voice', version: 1, content: { provider: 'azure', voiceId: 'calm-1' } })).toBe(false)
      expect(await voiceFields()).toEqual([])
    })
  })

  describe('display models', () => {
    const model = marketFile('model', { contentType: 'model/gltf-binary', format: 'vrm', byteSize: 90 * 1024 * 1024 })
    const cover = marketFile('cover', { byteSize: 2000 })

    function acquireModel(eventId: string, version: number, file = model, overrides: Partial<MarketAcquisition> = {}) {
      return market.receiveAcquisition({ eventId, userId: 'user-1', itemId: 'mio', kind: 'model', version, title: 'Mio', coverUrl: cover.url, content: { format: 'vrm', url: file.url }, files: [file, cover], ...overrides })
    }

    it('adds a ready model whose file and cover stay on the market, outside the storage quota', async () => {
      expect(await acquireModel('event-1', 1)).toBe(true)

      const [listed] = await models.list('user-1')
      expect(listed).toMatchObject({
        format: 'vrm',
        name: 'Mio',
        byteSize: model.byteSize,
        sha256: model.sha256,
        preview: { sha256: cover.sha256, byteSize: cover.byteSize },
        market: { itemId: 'mio', version: 1, coverUrl: cover.url },
        revision: 1,
      })
      expect(await models.createDownload('user-1', listed.id)).toMatchObject({ url: model.url, byteSize: model.byteSize, sha256: model.sha256 })
      expect((await models.createPreviewDownload('user-1', listed.id)).url).toBe(cover.url)
      // The quota is 100 bytes, and the market model is 90 MiB.
      const reserved = await models.reserveUpload('user-1', { id: 'own', requestId: 'req-1', format: 'vrm', name: 'Own', originalFilename: 'own.vrm', byteSize: 60, sha256: 'b'.repeat(64) })
      expect(reserved.upload).not.toBeNull()
    })

    it('keeps the usage terms of the version through an update notice', async () => {
      const terms = { redistribution: true, modification: 'share', commercialUse: false, attribution: true } as const
      expect(await acquireModel('event-1', 1, model, { terms })).toBe(true)
      expect((await models.list('user-1'))[0].market).toEqual({ itemId: 'mio', version: 1, terms, coverUrl: cover.url })

      await market.receiveUpdate({ itemId: 'mio', kind: 'model', version: 2 })
      expect((await models.list('user-1'))[0].market).toEqual({ itemId: 'mio', version: 1, latestVersion: 2, terms, coverUrl: cover.url })
    })

    it('replaces the file on a newer version and keeps the name that the user gave', async () => {
      await acquireModel('event-1', 1)
      const [listed] = await models.list('user-1')
      await models.rename('user-1', listed.id, 'My Mio', listed.revision)

      await market.receiveUpdate({ itemId: 'mio', kind: 'model', version: 2 })
      expect((await models.list('user-1'))[0].market).toEqual({ itemId: 'mio', version: 1, latestVersion: 2, coverUrl: cover.url })
      const next = marketFile('model-2', { contentType: 'model/gltf-binary', format: 'vrm' })
      await acquireModel('event-2', 2, next)

      const models2 = await models.list('user-1')
      expect(models2).toHaveLength(1)
      expect(models2[0]).toMatchObject({ id: listed.id, name: 'My Mio', sha256: next.sha256, market: { itemId: 'mio', version: 2, coverUrl: cover.url } })
      expect((await models.createDownload('user-1', listed.id)).url).toBe(next.url)
    })

    it('adds a new model after a deletion, and finds an update without a kind', async () => {
      await acquireModel('event-1', 1)
      const [deleted] = await models.list('user-1')
      await models.remove('user-1', deleted.id, deleted.revision)
      await acquireModel('event-1', 1)
      expect((await models.list('user-1')).filter(row => !row.deletedAt)).toEqual([])

      await acquireModel('event-2', 1)
      await market.receiveUpdate({ itemId: 'mio', version: 2 })

      const live = (await models.list('user-1')).filter(row => !row.deletedAt)
      expect(live).toHaveLength(1)
      expect(live[0].id).not.toBe(deleted.id)
      expect(live[0].market).toMatchObject({ latestVersion: 2 })
    })

    it('returns false for a model without its file or with another format', async () => {
      expect(await acquireModel('event-1', 1, model, { files: undefined })).toBe(false)
      expect(await acquireModel('event-2', 1, marketFile('zip', { format: 'live2d-zip' }))).toBe(false)
      expect(await models.list('user-1')).toEqual([])
    })
  })

  describe('backgrounds', () => {
    const image = marketFile('room', { contentType: 'image/webp', byteSize: 5000 })

    function acquireBackground(eventId: string, version: number, file = image) {
      return market.receiveAcquisition({ eventId, userId: 'user-1', itemId: 'room', kind: 'background', version, title: 'Room', content: { url: file.url }, files: [file] })
    }

    it('adds a ready background file on the market and keeps the name on a newer version', async () => {
      expect(await acquireBackground('event-1', 1)).toBe(true)
      const [row] = await db.select().from(schema.accountFiles)
      expect(row).toMatchObject({ kind: 'background', name: 'Room', contentType: 'image/webp', status: 'ready', objectKey: null, marketItemId: 'room', marketVersion: 1 })
      expect(await files.createDownload('user-1', row.id)).toMatchObject({ url: image.url, sha256: image.sha256 })
      await files.rename('user-1', row.id, 'Night', row.revision)

      await market.receiveUpdate({ itemId: 'room', kind: 'background', version: 2 })
      const next = marketFile('room-2', { contentType: 'image/png' })
      await acquireBackground('event-2', 2, next)

      const [synced] = await db.transaction(tx => files.readSyncFiles(tx, 'user-1', [row.id]))
      expect(synced).toMatchObject({ name: 'Night', contentType: 'image/png', sha256: next.sha256, market: { itemId: 'room', version: 2 } })
    })

    it('keeps the file quota for files in object storage', async () => {
      await acquireBackground('event-1', 1)

      const reserved = await files.reserveUpload('user-1', { id: 'own', requestId: 'req-1', kind: 'background', name: 'Own', contentType: 'image/png', byteSize: 90, sha256: 'c'.repeat(64) })
      expect(reserved.upload).not.toBeNull()
    })

    it('returns false for a file type that a background does not take', async () => {
      expect(await acquireBackground('event-1', 1, marketFile('motion', { contentType: 'application/x-vmd' }))).toBe(false)
      expect(await db.select().from(schema.accountFiles)).toEqual([])
    })

    it('gives a new background an id that encodes a local background id', async () => {
      await acquireBackground('event-1', 1)

      const [row] = await db.select().from(schema.accountFiles)
      expect(decodeAccountId(row.id)).toMatch(/^bg-/)
    })
  })

  describe('characters with the items that they use', () => {
    const modelFile = marketFile('model', { contentType: 'model/gltf-binary', format: 'vrm' })
    const image = marketFile('room', { contentType: 'image/webp' })

    const modelRequirement: MarketRequirement = { itemId: 'mio', kind: 'model', version: 3, title: 'Mio', content: { format: 'vrm', url: modelFile.url }, files: [modelFile], localId: 'author-model' }
    const backgroundRequirement: MarketRequirement = { itemId: 'room', kind: 'background', version: 1, title: 'Room', content: { url: image.url }, files: [image], localId: 'bg-author-room' }
    const voiceRequirement: MarketRequirement = { itemId: 'calm', kind: 'voice', version: 1, title: 'Calm Voice', content: { provider: 'azure', voiceId: 'calm-1' } }
    // The model as an item of its own, without the id that a card uses for it.
    const { localId: _localId, ...modelItem } = modelRequirement

    function cardUsing(name: string) {
      return {
        name,
        extensions: { airi: {
          avatarModels: [{ id: 'default', displayModelId: 'author-model', name: 'Default' }, { id: 'preset', displayModelId: 'preset-vrm-1' }],
          modules: { activeBackgroundId: 'bg-author-room', speech: { provider: 'azure', voice_id: 'calm-1' } },
        } },
      }
    }

    function acquireCharacter(eventId: string, itemId: string, requires: MarketRequirement[]) {
      return market.receiveAcquisition({ eventId, userId: 'user-1', itemId, kind: 'character', version: 1, content: { card: cardUsing(itemId) }, requires })
    }

    it('writes each used item into the library and moves the card to their rows', async () => {
      expect(await acquireCharacter('event-1', 'iru', [modelRequirement, backgroundRequirement, voiceRequirement])).toBe(true)

      const [model] = await models.list('user-1')
      expect(model).toMatchObject({ name: 'Mio', market: { itemId: 'mio', version: 3 } })
      const [background] = await db.select().from(schema.accountFiles)
      expect(background).toMatchObject({ marketItemId: 'room', marketEventId: 'event-1' })
      const { documents } = await voices.list('user-1')
      expect(documents.map(fieldsOf)).toMatchObject([{ '/name': 'Calm Voice', [SOURCE]: { itemId: 'calm', version: 1 } }])

      const card = await liveCardOf('user-1')
      expect(card?.fields['/extensions/airi/avatarModels']).toEqual([{ id: 'default', displayModelId: model.id, name: 'Default' }, { id: 'preset', displayModelId: 'preset-vrm-1' }])
      expect(card?.fields['/extensions/airi/modules/activeBackgroundId']).toBe(decodeAccountId(background.id))
      expect(card?.fields['/extensions/airi/modules/speech']).toEqual({ provider: 'azure', voice_id: 'calm-1' })
    })

    it('keeps one row of an item that two characters use, at the version that the account has', async () => {
      await acquireCharacter('event-1', 'iru', [modelRequirement])
      const [model] = await models.list('user-1')

      await acquireCharacter('event-2', 'nova', [{ ...modelRequirement, version: 4 }])

      const listed = await models.list('user-1')
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({ id: model.id, revision: model.revision, market: { itemId: 'mio', version: 3 } })
      expect((await liveCardOf('user-1', 'nova'))?.fields['/extensions/airi/avatarModels']).toMatchObject([{ displayModelId: model.id }, {}])
    })

    it('uses a model that the user got before the character', async () => {
      await market.receiveAcquisition({ eventId: 'event-0', userId: 'user-1', ...modelItem })
      const [model] = await models.list('user-1')

      await acquireCharacter('event-1', 'iru', [modelRequirement])

      expect(await models.list('user-1')).toHaveLength(1)
      expect((await liveCardOf('user-1'))?.fields['/extensions/airi/avatarModels']).toMatchObject([{ displayModelId: model.id }, {}])
    })

    it('adds a new row for an item that the user deleted', async () => {
      await acquireCharacter('event-1', 'iru', [modelRequirement])
      const [deleted] = await models.list('user-1')
      await models.remove('user-1', deleted.id, deleted.revision)

      await acquireCharacter('event-2', 'iru', [modelRequirement])

      const live = (await models.list('user-1')).filter(row => !row.deletedAt)
      expect(live).toHaveLength(1)
      expect(live[0].id).not.toBe(deleted.id)
      expect((await liveCardOf('user-1'))?.fields['/extensions/airi/avatarModels']).toMatchObject([{ displayModelId: live[0].id }, {}])
    })

    it('changes nothing on a second delivery of the same event', async () => {
      await acquireCharacter('event-1', 'iru', [modelRequirement, backgroundRequirement])
      await acquireCharacter('event-1', 'iru', [modelRequirement, backgroundRequirement])

      expect(await models.list('user-1')).toHaveLength(1)
      expect(await db.select().from(schema.accountFiles)).toHaveLength(1)
      expect(await cardsOf('user-1')).toHaveLength(1)
    })

    it('adds no item of an older version that arrives late', async () => {
      await market.receiveAcquisition({ eventId: 'event-2', userId: 'user-1', itemId: 'iru', kind: 'character', version: 2, content: { card: cardUsing('iru') }, requires: [voiceRequirement] })

      await market.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', itemId: 'iru', kind: 'character', version: 1, content: { card: cardUsing('iru') }, requires: [modelRequirement] })

      expect(await models.list('user-1')).toEqual([])
      expect((await liveCardOf('user-1'))?.fields[SOURCE]).toEqual({ itemId: 'iru', version: 2 })
    })

    it('writes nothing when a used item does not fit its kind', async () => {
      expect(await acquireCharacter('event-1', 'iru', [modelRequirement, { ...backgroundRequirement, files: undefined }])).toBe(false)

      expect(await models.list('user-1')).toEqual([])
      expect(await cardsOf('user-1')).toEqual([])
    })

    it('returns false for requires on a kind that names no other item', async () => {
      expect(await market.receiveAcquisition({ eventId: 'event-1', userId: 'user-1', ...modelItem, requires: [voiceRequirement] })).toBe(false)
      expect(await models.list('user-1')).toEqual([])
    })
  })
})
