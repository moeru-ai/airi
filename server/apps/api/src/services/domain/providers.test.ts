import type { Database } from '../../libs/db'

import { Buffer } from 'node:buffer'

import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createEnvelopeCrypto } from '../../utils/envelope-crypto'
import { createChatService } from './chats'
import { createProviderService } from './providers'
import { createSyncFeedService } from './sync-feed'

import * as schema from '../../schemas'

describe('providerService', () => {
  let db: Database
  let service: ReturnType<typeof createProviderService>
  let testUser: { id: string }

  beforeAll(async () => {
    db = await mockDB(schema)
    service = createProviderService(db, createEnvelopeCrypto({ masterKey: Buffer.alloc(32, 7) }))

    const [user] = await db.insert(schema.user).values({
      id: 'user-1',
      name: 'Test User',
      email: 'test@example.com',
    }).returning()
    testUser = user
  })

  // https://github.com/moeru-ai/airi/pull/2471#discussion_r3997091188
  it('stores the client instance id apart from the server primary key', async () => {
    const result = await service.upsert({
      instanceId: 'prov-1',
      ownerId: testUser.id,
      definitionId: 'openai',
      config: { apiKey: 'sk-123' },
    })

    expect(result.instanceId).toBe('prov-1')
    expect(result.id).not.toBe('prov-1')
    expect(result.definitionId).toBe('openai')
    expect(result.config).toEqual({ apiKey: 'sk-123' })
    expect(result.deletedAt).toBeNull()
    expect(result.updatedAt).toEqual(expect.any(String))

    const stored = await db.query.userProviderConfigs.findFirst({
      where: eq(schema.userProviderConfigs.id, result.id),
    })
    expect(stored?.instanceId).toBe('prov-1')
    expect(stored?.config.startsWith('v1.')).toBe(true)
    expect(stored?.config).not.toContain('sk-123')
  })

  it('lists live rows and tombstones for the owner', async () => {
    await service.upsert({
      instanceId: 'prov-2',
      ownerId: testUser.id,
      definitionId: 'anthropic',
      config: { apiKey: 'sk-live' },
    })
    await service.upsert({
      instanceId: 'prov-3',
      ownerId: testUser.id,
      definitionId: 'anthropic',
      config: { apiKey: 'sk-gone' },
    })
    await service.tombstone('prov-3', testUser.id)

    const listed = await service.listAll(testUser.id)
    const instanceIds = listed.map(row => row.instanceId).sort()
    expect(instanceIds).toEqual(['prov-1', 'prov-2', 'prov-3'])

    const tombstone = listed.find(row => row.instanceId === 'prov-3')
    expect(tombstone?.deletedAt).toEqual(expect.any(String))
    expect(tombstone?.config).toEqual({ apiKey: 'sk-gone' })
  })

  it('lets a later write overwrite the stored replica', async () => {
    const first = await service.upsert({
      instanceId: 'prov-1',
      ownerId: testUser.id,
      definitionId: 'openai',
      config: { apiKey: 'sk-new' },
    })

    const overwritten = await service.upsert({
      instanceId: 'prov-1',
      ownerId: testUser.id,
      definitionId: 'openai',
      config: { apiKey: 'sk-overwritten' },
    })

    expect(overwritten.id).toBe(first.id)
    expect(overwritten.config).toEqual({ apiKey: 'sk-overwritten' })
    expect(overwritten.deletedAt).toBeNull()
  })

  it('does not change createdAt on later writes', async () => {
    const first = (await service.listAll(testUser.id)).find(row => row.instanceId === 'prov-2')!
    const updated = await service.upsert({
      instanceId: 'prov-2',
      ownerId: testUser.id,
      definitionId: 'anthropic',
      config: { apiKey: 'sk-later' },
    })

    expect(updated.createdAt).toBe(first.createdAt)
    expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt))
  })

  it('lets two owners keep the same client instance id', async () => {
    const [otherUser] = await db.insert(schema.user).values({
      id: 'user-2',
      name: 'Other User',
      email: 'other@example.com',
    }).returning()

    const other = await service.upsert({
      instanceId: 'prov-1',
      ownerId: otherUser.id,
      definitionId: 'openai',
      config: { apiKey: 'sk-other' },
    })

    expect(other.instanceId).toBe('prov-1')
    expect(other.config).toEqual({ apiKey: 'sk-other' })

    const ownerRows = await service.listAll(testUser.id)
    const otherRows = await service.listAll(otherUser.id)
    expect(ownerRows.find(row => row.instanceId === 'prov-1')?.config).toEqual({ apiKey: 'sk-overwritten' })
    expect(otherRows.map(row => row.instanceId)).toEqual(['prov-1'])
    expect(otherRows[0]?.id).not.toBe(ownerRows.find(row => row.instanceId === 'prov-1')?.id)
    expect(otherRows[0]?.config).toEqual({ apiKey: 'sk-other' })
  })

  // https://github.com/moeru-ai/airi/pull/2471#discussion_r3999470562
  it('accepts concurrent first writes of the same owner and instance id', async () => {
    // ROOT CAUSE:
    //
    // upsert selected insert vs update after findOwnedRow. Two first PUTs
    // for a fixed client id could both see no row. The unique index then
    // rejected one write with 500.
    //
    // INSERT ON CONFLICT DO UPDATE makes both requests succeed as one row.
    const results = await Promise.all([
      service.upsert({
        instanceId: 'openai',
        ownerId: testUser.id,
        definitionId: 'openai',
        config: { apiKey: 'sk-a' },
      }),
      service.upsert({
        instanceId: 'openai',
        ownerId: testUser.id,
        definitionId: 'openai',
        config: { apiKey: 'sk-b' },
      }),
    ])

    expect(results).toHaveLength(2)
    expect(results[0]?.instanceId).toBe('openai')
    expect(results[1]?.instanceId).toBe('openai')
    expect(results[0]?.id).toBe(results[1]?.id)

    const listed = await service.listAll(testUser.id)
    const openaiRows = listed.filter(row => row.instanceId === 'openai')
    expect(openaiRows).toHaveLength(1)
    expect(['sk-a', 'sk-b']).toContain(openaiRows[0]?.config.apiKey)
  })

  it('puts each write on the change feed of its owner, and pushes only the cursors', async () => {
    const pushes: unknown[] = []
    const stop = service.onSyncPush(push => pushes.push(push))
    const feed = createSyncFeedService(db, createChatService(db), [
      { category: 'provider', changeSetKey: 'providers', readItems: (tx, ownerId, ids) => service.readSyncProviders(tx, ownerId, ids), backfillChanges: (tx, ownerId) => service.backfillChanges(tx, ownerId) },
    ])
    const owner = 'feed-owner'
    await service.upsert({ ownerId: owner, instanceId: 'feed-1', definitionId: 'openai', config: { apiKey: 'sk-example' } })

    const first = await feed.readChanges(owner, { since: 0 })
    expect(first.changes.providers).toEqual([expect.objectContaining({ id: 'feed-1', definitionId: 'openai', config: { apiKey: 'sk-example' }, deletedAt: null })])
    expect((await feed.readChanges('another-owner', { since: 0 })).changes.providers).toEqual([])

    await service.tombstone('feed-1', owner)
    const second = await feed.readChanges(owner, { since: first.cursor })
    expect(second.changes.providers).toEqual([expect.objectContaining({ id: 'feed-1', config: {}, deletedAt: expect.any(String) })])

    stop()
    expect(pushes).toHaveLength(2)
    // A push never carries the configuration, so a key never travels over the socket.
    expect(JSON.stringify(pushes)).not.toContain('sk-example')
    expect(pushes[0]).toEqual({ userId: owner, event: { fromCursor: expect.any(Number), cursor: expect.any(Number) } })
  })

  it('gives connections from before the change feed their change rows at the first read', async () => {
    const owner = 'backfill-owner'
    await service.upsert({ ownerId: owner, instanceId: 'old-1', definitionId: 'openai', config: { apiKey: 'sk-old' } })
    // A connection written before the feed has no change row.
    await db.delete(schema.accountChanges).where(eq(schema.accountChanges.ownerId, owner))
    const feed = createSyncFeedService(db, createChatService(db), [
      { category: 'provider', changeSetKey: 'providers', readItems: (tx, ownerId, ids) => service.readSyncProviders(tx, ownerId, ids), backfillChanges: (tx, ownerId) => service.backfillChanges(tx, ownerId) },
    ])

    const first = await feed.readChanges(owner, { since: 0 })
    expect(first.changes.providers?.map(provider => provider.id)).toEqual(['old-1'])
    expect((await feed.readChanges(owner, { since: first.cursor })).changes.providers).toEqual([])
  })
})
