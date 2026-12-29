import type { SyncChangesEvent } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'

import { Buffer } from 'node:buffer'

import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { createEnvelopeCrypto } from '../../utils/envelope-crypto'
import { createChatService } from './chats'
import { createDocumentStores, documentKinds } from './document-stores'
import { createSyncFeedService, documentFeedSources } from './sync-feed'

import * as schema from '../../schemas'

const envelopeCrypto = createEnvelopeCrypto({ masterKey: Buffer.alloc(32, 9) })

describe('document stores', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB(schema)
  })

  it('returns the settings, recipes, and tool cards of an account in the feed, each under its own key', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)
    const feed = createSyncFeedService(db, createChatService(db), documentFeedSources(documentKinds(stores)))

    await stores.setting.push('owner', 'preferences', [
      { key: '/general/language', baseRevision: 0, value: 'zh-Hans' },
      { key: '/general/theme-hue', baseRevision: 0, value: 220 },
    ])
    await stores.recipe.push('owner', 'morning-news', [{ key: '/recipe', baseRevision: 0, value: { title: 'Morning news' } }])
    await stores['tool-card'].push('owner', 'weather', [{ key: '/card', baseRevision: 0, value: { layout: [] } }])
    // Another account sees nothing of it.
    await stores.setting.push('guest', 'preferences', [{ key: '/general/language', baseRevision: 0, value: 'en' }])

    const { changes } = await feed.readChanges('owner', { since: 0 })
    expect(changes.settings?.map(document => document.id)).toEqual(['preferences'])
    expect(changes.settings?.[0].fields.map(field => [field.key, field.value])).toEqual([['/general/language', 'zh-Hans'], ['/general/theme-hue', 220]])
    expect(changes.recipes?.map(document => document.id)).toEqual(['morning-news'])
    expect(changes.toolCards?.map(document => document.id)).toEqual(['weather'])
    expect(changes.characterCards).toEqual([])
  })

  it('announces a new erasure once even before a device uploads the field', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)
    const feed = createSyncFeedService(db, createChatService(db), documentFeedSources(documentKinds(stores)))
    const memory = stores['character-memory']
    const events: SyncChangesEvent[] = []
    memory.onSyncPush(push => events.push(push.event))
    await memory.erasures!.erase('owner', { ids: ['offline'] })
    await memory.erasures!.erase('owner', { ids: ['offline'] })
    expect(events).toEqual([{ fromCursor: 0, cursor: 1 }])
    await stores.setting.push('owner', 'preferences', [{ key: '/theme', baseRevision: 0, value: 'dark' }])
    const first = await feed.readChanges('owner', { since: 0, limit: 1 })
    expect(first).toMatchObject({ cursor: 1, hasMore: true, changes: { memoryErasuresChanged: true, characterMemories: [], settings: [] } })
    const second = await feed.readChanges('owner', { since: first.cursor })
    expect(second.changes.memoryErasuresChanged).toBeUndefined()
    expect(second.changes.settings).toHaveLength(1)
    expect((await feed.readChanges('owner', { since: 0, legacyMemoryClient: true })).changes.memoryErasuresChanged).toBeUndefined()
    expect((await feed.readChanges('other', { since: 0 })).changes.memoryErasuresChanged).toBeUndefined()
    expect((await feed.readChanges('owner', { since: 0, categories: ['setting'] })).changes.memoryErasuresChanged).toBeUndefined()
    await memory.erasures!.erase('owner', { ids: ['offline', 'later'] })
    expect(events[1]).toEqual({ fromCursor: 2, cursor: 3 })
    expect((await feed.readChanges('owner', { since: 2 })).changes.memoryErasuresChanged).toBe(true)
  })

  it('keeps disabled memory out of socket payloads and feeds for devices without lifecycle support', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)
    const feed = createSyncFeedService(db, createChatService(db), documentFeedSources(documentKinds(stores)))
    const memory = stores['character-memory']
    const events: SyncChangesEvent[] = []
    memory.onSyncPush(push => events.push(push.event))
    const value = { body: 'Monday', description: 'Deadline', updatedAt: 1 }
    await memory.push('owner', 'card', [{ key: '/m', baseRevision: 0, value }])
    const first = await feed.readChanges('owner', { since: 0, legacyMemoryClient: true })
    expect(first.changes.characterMemories).toHaveLength(1)
    expect(events[0]?.changes?.characterMemories).toHaveLength(1)

    await memory.push('owner', 'card', [{ key: '/m', baseRevision: 1, value: { ...value, disabled: true } }])
    await stores.setting.push('owner', 'preferences', [{ key: '/theme', baseRevision: 0, value: 'dark' }])
    const older = await feed.readChanges('owner', { since: first.cursor, legacyMemoryClient: true })
    const current = await feed.readChanges('owner', { since: first.cursor, legacyMemoryClient: false })
    expect(events[1]?.changes).toBeUndefined()
    expect(older.changes.characterMemories).toEqual([])
    expect(older.changes.settings).toHaveLength(1)
    expect(current.changes.characterMemories).toHaveLength(1)
  })

  it('keeps the changes of two devices to two settings of one group', async () => {
    const { setting } = createDocumentStores(db, envelopeCrypto)
    await setting.push('owner', 'preferences', [{ key: '/general/language', baseRevision: 0, value: 'en' }])

    // Both devices start from revision 1 and change different settings.
    await setting.push('owner', 'preferences', [{ key: '/general/language', baseRevision: 1, value: 'ja' }])
    const second = await setting.push('owner', 'preferences', [{ key: '/chat/send-mode', baseRevision: 0, value: 'enter' }])

    expect(second.conflicts).toEqual([])
    expect(second.document.fields.map(field => [field.key, field.value]).sort()).toEqual([['/chat/send-mode', 'enter'], ['/general/language', 'ja']])
  })

  it('pushes a stored setting to the devices of the account under `settings`', async () => {
    const { setting } = createDocumentStores(db, envelopeCrypto)
    const events: SyncChangesEvent[] = []
    setting.onSyncPush(push => events.push(push.event))

    await setting.push('owner', 'characters', [{ key: '/model-settings/hiyori/scale', baseRevision: 0, value: 1.2 }])

    expect(events[0]?.changes?.settings?.[0]?.id).toBe('characters')
  })

  it.each([
    ['an unknown setting group', 'setting', 'device', '/general/language', 'en'],
    ['a key without a slash', 'setting', 'preferences', 'language', 'en'],
    ['a key deeper than four parts', 'setting', 'preferences', '/a/b/c/d/e', 'en'],
    ['a recipe id with a slash', 'recipe', 'a/b', '/recipe', {}],
    ['a setting over 64 KiB', 'setting', 'preferences', '/general/notes', 'x'.repeat(64 * 1024)],
  ] as const)('rejects %s', async (_name, category, documentId, key, value) => {
    const stores = createDocumentStores(db, envelopeCrypto)

    await expect(stores[category].push('owner', documentId, [{ key, baseRevision: 0, value }])).rejects.toMatchObject({ statusCode: 400 })
    expect(await stores[category].list('owner')).toEqual({ documents: [] })
  })

  it('seals a secret setting, returns it open to the owner, and pushes only the cursors of its document', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)
    const events: SyncChangesEvent[] = []
    stores.setting.onSyncPush(push => events.push(push.event))

    const pushed = await stores.setting.push('owner', 'providers', [{ key: '/web-search/api-key', baseRevision: 0, value: 'sk-example', secret: true }])
    expect(pushed.document.fields).toEqual([expect.objectContaining({ key: '/web-search/api-key', value: 'sk-example' })])

    const [row] = await db.select().from(schema.accountSettingFields)
    expect(row.secret).toBe(true)
    expect(JSON.stringify(row.value)).not.toContain('sk-example')

    // The same value again is no change. The value without the secret mark is one.
    expect((await stores.setting.push('owner', 'providers', [{ key: '/web-search/api-key', baseRevision: 1, value: 'sk-example', secret: true }])).document.revision).toBe(1)

    const { documents } = await stores.setting.list('owner')
    expect(documents[0]?.fields.map(field => field.value)).toEqual(['sk-example'])
    const snapshot = await stores.setting.snapshot('owner', 'providers', 1)
    expect(snapshot?.fields).toEqual([{ key: '/web-search/api-key', value: 'sk-example' }])

    expect(events).toEqual([{ fromCursor: expect.any(Number), cursor: expect.any(Number) }])
  })

  it('keeps a sealed field from a push that does not mark it secret, as from an older client', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)
    await stores.setting.push('owner', 'providers', [{ key: '/web-search/api-key', baseRevision: 0, value: 'sk-example', secret: true }])

    const removal = await stores.setting.push('owner', 'providers', [{ key: '/web-search/api-key', baseRevision: 1, removed: true }])
    const open = await stores.setting.push('owner', 'providers', [{ key: '/web-search/api-key', baseRevision: 1, value: 'sk-open' }])
    expect(removal.conflicts).toEqual(['/web-search/api-key'])
    expect(open.conflicts).toEqual(['/web-search/api-key'])

    const marked = await stores.setting.push('owner', 'providers', [{ key: '/web-search/api-key', baseRevision: 1, removed: true, secret: true }])
    expect(marked.conflicts).toEqual([])
    expect(marked.document.fields).toEqual([])
  })

  it('refuses a secret field in a kind of document without secrets', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)

    await expect(stores.recipe.push('owner', 'morning-news', [{ key: '/recipe', baseRevision: 0, value: 'x', secret: true }])).rejects.toMatchObject({ statusCode: 400 })
  })

  it('removes the documents of an account at the account deletion', async () => {
    const stores = createDocumentStores(db, envelopeCrypto)
    await stores.setting.push('owner', 'preferences', [{ key: '/general/language', baseRevision: 0, value: 'en' }])
    await stores.recipe.push('owner', 'morning-news', [{ key: '/recipe', baseRevision: 0, value: { title: 'Morning news' } }])

    for (const { store } of documentKinds(stores))
      await store.deleteAllForUser('owner')

    // The document rows stay as deletion marks, so other devices drop the documents. The content is gone.
    expect((await stores.setting.list('owner')).documents.map(document => [document.id, document.fields, document.deletedAt !== null])).toEqual([['preferences', [], true]])
    expect(await db.select().from(schema.accountRecipeFields)).toEqual([])
  })
})
