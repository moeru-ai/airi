import type { Database } from '../../libs/db'
import type { FieldSyncPush, FieldSyncStore } from './field-sync'

import { Buffer } from 'node:buffer'

import { providerConnectionFieldKey } from '@proj-airi/server-sdk-shared'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createEnvelopeCrypto } from '../../utils/envelope-crypto'
import { createAccountSettingService } from './account-documents'
import { createChatService } from './chats'
import { createProviderService, providerConfigAad } from './providers'
import { createSyncFeedService, documentFeedSources } from './sync-feed'

import * as schema from '../../schemas'

const envelopeCrypto = createEnvelopeCrypto({ masterKey: Buffer.alloc(32, 7) })

/** Writes a connection the way the API stored it before the setting documents. */
async function insertOldRow(db: Database, row: { ownerId: string, instanceId: string, config: Record<string, unknown>, deletedAt?: Date }) {
  await db.insert(schema.userProviderConfigs).values({
    ownerId: row.ownerId,
    instanceId: row.instanceId,
    definitionId: 'openai',
    config: envelopeCrypto.encryptKey(JSON.stringify(row.config), providerConfigAad(row.ownerId, row.instanceId)),
    deletedAt: row.deletedAt,
  })
}

describe('providerService', () => {
  let db: Database
  let settings: FieldSyncStore
  let service: ReturnType<typeof createProviderService>

  beforeAll(async () => {
    db = await mockDB(schema)
    settings = createAccountSettingService(db, envelopeCrypto)
    service = createProviderService(db, settings)
  })

  it('stores a connection as a sealed field of the providers setting document', async () => {
    const owner = 'sealed-owner'
    const result = await service.upsert({ instanceId: 'prov-1', ownerId: owner, definitionId: 'openai', config: { apiKey: 'sk-123' } })

    expect(result).toEqual(expect.objectContaining({ instanceId: 'prov-1', definitionId: 'openai', config: { apiKey: 'sk-123' }, deletedAt: null }))

    const rows = await db.select().from(schema.accountSettingFields).where(eq(schema.accountSettingFields.ownerId, owner))
    expect(rows).toEqual([expect.objectContaining({ documentId: 'providers', key: providerConnectionFieldKey('prov-1'), secret: true })])
    expect(JSON.stringify(rows[0].value)).not.toContain('sk-123')

    // The settings route returns the open value to the owner.
    const listed = await settings.list(owner)
    expect(listed.documents[0]?.fields).toEqual([
      expect.objectContaining({ key: providerConnectionFieldKey('prov-1'), value: { id: 'prov-1', definitionId: 'openai', config: { apiKey: 'sk-123' } } }),
    ])
  })

  it('lets a later write overwrite the stored connection, also after a device changed it', async () => {
    const owner = 'overwrite-owner'
    await service.upsert({ instanceId: 'prov-1', ownerId: owner, definitionId: 'openai', config: { apiKey: 'sk-a' } })
    const [field] = (await settings.list(owner)).documents[0]!.fields
    await settings.push(owner, 'providers', [{ key: field.key, baseRevision: field.revision, value: { id: 'prov-1', definitionId: 'openai', config: { apiKey: 'sk-device' } }, secret: true }])

    await service.upsert({ instanceId: 'prov-1', ownerId: owner, definitionId: 'openai', config: { apiKey: 'sk-b' } })

    expect(await service.listAll(owner)).toEqual([expect.objectContaining({ instanceId: 'prov-1', config: { apiKey: 'sk-b' } })])
  })

  it('lists a removed connection as a deletion, and refuses an unknown one', async () => {
    const owner = 'tombstone-owner'
    await service.upsert({ instanceId: 'prov-1', ownerId: owner, definitionId: 'openai', config: { apiKey: 'sk-a' } })
    await service.tombstone('prov-1', owner)
    // A second deletion changes nothing.
    await service.tombstone('prov-1', owner)

    expect(await service.listAll(owner)).toEqual([expect.objectContaining({ instanceId: 'prov-1', config: {}, deletedAt: expect.any(String) })])
    expect((await settings.list(owner)).documents[0]?.fields).toEqual([])
    await expect(service.tombstone('missing', owner)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('lets two owners keep the same client instance id', async () => {
    await service.upsert({ instanceId: 'shared', ownerId: 'owner-a', definitionId: 'openai', config: { apiKey: 'sk-a' } })
    await service.upsert({ instanceId: 'shared', ownerId: 'owner-b', definitionId: 'openai', config: { apiKey: 'sk-b' } })

    expect((await service.listAll('owner-a')).map(row => row.config)).toEqual([{ apiKey: 'sk-a' }])
    expect((await service.listAll('owner-b')).map(row => row.config)).toEqual([{ apiKey: 'sk-b' }])
  })

  it('refuses an instance id that is not a field key part', async () => {
    await expect(service.upsert({ instanceId: 'a/b', ownerId: 'bad-id-owner', definitionId: 'openai', config: {} })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('moves the old rows of an account into the setting document at its first request, once', async () => {
    const owner = 'migrate-owner'
    await insertOldRow(db, { ownerId: owner, instanceId: 'old-live', config: { apiKey: 'sk-live' } })
    await insertOldRow(db, { ownerId: owner, instanceId: 'old-deleted', config: { apiKey: 'sk-gone' }, deletedAt: new Date() })
    await insertOldRow(db, { ownerId: owner, instanceId: 'old-written', config: { apiKey: 'sk-old' } })
    // A device wrote this connection to the setting document before the move. Its value wins.
    await db.insert(schema.accountSettings).values({ ownerId: owner, documentId: 'providers', revision: 1 })
    await db.insert(schema.accountSettingFields).values({ ownerId: owner, documentId: 'providers', key: providerConnectionFieldKey('old-written'), value: { id: 'old-written', definitionId: 'openai', config: { apiKey: 'sk-new' } }, revision: 1 })

    const first = await service.listAll(owner)
    expect(first.map(row => [row.instanceId, row.config, row.deletedAt !== null])).toEqual([
      // The deletion moves without its key, so older clients still read it as a deletion.
      ['old-deleted', {}, true],
      ['old-live', { apiKey: 'sk-live' }, false],
      ['old-written', { apiKey: 'sk-new' }, false],
    ])
    const stored = await db.select().from(schema.accountSettingFields).where(eq(schema.accountSettingFields.ownerId, owner))
    expect(JSON.stringify(stored)).not.toContain('sk-gone')

    const marked = await db.select().from(schema.userProviderConfigs).where(eq(schema.userProviderConfigs.ownerId, owner))
    expect(marked.every(row => row.migratedAt !== null)).toBe(true)
    // The rows stay unchanged otherwise, for a rollback.
    expect(marked.find(row => row.instanceId === 'old-live')?.deletedAt).toBeNull()

    // A removal after the move stays: the move runs once.
    await service.tombstone('old-live', owner)
    await settings.list(owner)
    expect((await service.listAll(owner)).find(row => row.instanceId === 'old-live')?.deletedAt).toEqual(expect.any(String))
  })

  it('keeps listing a deletion for older clients after many later writes', async () => {
    const owner = 'compact-owner'
    await service.upsert({ instanceId: 'gone', ownerId: owner, definitionId: 'openai', config: { apiKey: 'sk-a' } })
    await service.tombstone('gone', owner)
    // The history keeps five revisions of each key. Later writes of another connection compact older rows.
    for (let i = 0; i < 8; i++)
      await service.upsert({ instanceId: 'other', ownerId: owner, definitionId: 'openai', config: { apiKey: `sk-${i}` } })

    expect((await service.listAll(owner)).find(row => row.instanceId === 'gone')?.deletedAt).toEqual(expect.any(String))
  })

  it('leaves a row that the settings refuse behind, and moves the others', async () => {
    const owner = 'large-owner'
    await insertOldRow(db, { ownerId: owner, instanceId: 'large', config: { apiKey: 'x'.repeat(70 * 1024) } })
    await insertOldRow(db, { ownerId: owner, instanceId: 'small', config: { apiKey: 'sk-small' } })

    expect((await service.listAll(owner)).map(row => row.instanceId)).toEqual(['small'])
    const rows = await db.select().from(schema.userProviderConfigs).where(eq(schema.userProviderConfigs.ownerId, owner))
    expect(rows.every(row => row.migratedAt !== null)).toBe(true)
  })

  it('keeps a connection with an empty config that the document has when an old deleted row of it moves', async () => {
    const owner = 'empty-config-owner'
    await service.upsert({ instanceId: 'same', ownerId: owner, definitionId: 'openai', config: {} })
    await insertOldRow(db, { ownerId: owner, instanceId: 'same', config: {}, deletedAt: new Date() })

    expect(await service.listAll(owner)).toEqual([expect.objectContaining({ instanceId: 'same', deletedAt: null })])
  })

  it('returns the open connection on the feed of its owner, and pushes only the cursors', async () => {
    const owner = 'feed-owner'
    await insertOldRow(db, { ownerId: owner, instanceId: 'feed-old', config: { apiKey: 'sk-old' } })
    const pushes: FieldSyncPush[] = []
    const stop = settings.onSyncPush(push => pushes.push(push))
    const feed = createSyncFeedService(db, createChatService(db), documentFeedSources([{ category: 'setting', store: settings }]))

    // The feed read moves the old row first, outside its own transaction.
    const first = await feed.readChanges(owner, { since: 0 })
    expect(first.changes.settings).toEqual([expect.objectContaining({
      id: 'providers',
      fields: [expect.objectContaining({ key: providerConnectionFieldKey('feed-old'), value: { id: 'feed-old', definitionId: 'openai', config: { apiKey: 'sk-old' } } })],
    })])
    expect((await feed.readChanges('another-owner', { since: 0 })).changes.settings).toEqual([])

    await service.upsert({ ownerId: owner, instanceId: 'feed-new', definitionId: 'openai', config: { apiKey: 'sk-example' } })
    stop()

    expect(pushes.length).toBeGreaterThan(0)
    // A document with a secret field goes without content, so a key never travels over the socket.
    expect(JSON.stringify(pushes)).not.toContain('sk-')
    expect(pushes.every(push => push.event.changes === undefined)).toBe(true)
  })
})
