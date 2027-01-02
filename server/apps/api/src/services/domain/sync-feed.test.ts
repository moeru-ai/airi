import type { Database } from '../../libs/db'
import type { SyncMetrics } from '../../otel'

import { emptyDocumentChanges } from '@proj-airi/server-sdk-shared'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { accountChanges, accountSyncCursors } from '../../schemas/account-changes'
import { attachments } from '../../schemas/attachments'
import { characterCardFields, characterCards } from '../../schemas/character-cards'
import { createCharacterCardService } from './character-cards'
import { createChatService } from './chats'
import { createSyncFeedService, documentFeedSources, FEED_HYDRATION_BATCH_SIZE } from './sync-feed'

import * as schema from '../../schemas/chats'

function chatOf(id: string, count: number, content = 'Hello') {
  return {
    id,
    title: id,
    createdAt: '2026-10-01T09:00:00.000Z',
    messages: Array.from({ length: count }, (_, index) => ({ id: `${id}-${index + 1}`, role: 'user' as const, content, createdAt: '2026-10-01T09:00:00.000Z' })),
  }
}

describe('sync feed', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB({ ...schema, attachments, accountChanges, accountSyncCursors, characterCards, characterCardFields })
  })

  it('returns each change after the cursor with its content, and nothing for the returned cursor', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    await chats.batchWriteChats('owner', [chatOf('a', 2)])

    const first = await feed.readChanges('owner', { since: 0 })
    expect(first).toMatchObject({ cursor: 3, hasMore: false })
    expect(first.changes.chats.map(chat => chat.id)).toEqual(['a'])
    expect(first.changes.messages.map(message => [message.id, message.seq, message.content])).toEqual([['a-1', 1, 'Hello'], ['a-2', 2, 'Hello']])

    expect(await feed.readChanges('owner', { since: first.cursor })).toEqual({ cursor: 3, hasMore: false, changes: { chats: [], messages: [], ...emptyDocumentChanges(), files: [], displayModels: [] } })

    await chats.batchWriteChats('owner', [{ id: 'a', messages: [{ id: 'a-1', role: 'user', content: 'Edited' }] }])
    const second = await feed.readChanges('owner', { since: first.cursor })
    expect(second.cursor).toBe(4)
    expect(second.changes.messages.map(message => [message.id, message.seq, message.content])).toEqual([['a-1', 1, 'Edited']])
  })

  it('returns a deleted chat and a deleted message with their marks', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    await chats.batchWriteChats('owner', [chatOf('a', 1), chatOf('b', 1)])
    const { cursor } = await feed.readChanges('owner', { since: 0 })

    await chats.batchWriteChats('owner', [{ id: 'a', deleted: true, messages: [] }, { id: 'b', messages: [{ id: 'b-1', deleted: true }] }])

    const { changes } = await feed.readChanges('owner', { since: cursor })
    // The deleted message of b brings its chat, which stays.
    expect(changes.chats.map(chat => [chat.id, chat.deletedAt !== null])).toEqual([['a', true], ['b', false]])
    expect(changes.messages.map(message => [message.id, message.content, message.deletedAt !== null])).toEqual([['b-1', '', true]])
  })

  it('reads in pages, and selects categories', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    await chats.batchWriteChats('owner', [chatOf('a', 5)])

    const first = await feed.readChanges('owner', { since: 0, limit: 4 })
    expect(first).toMatchObject({ cursor: 4, hasMore: true })
    const second = await feed.readChanges('owner', { since: first.cursor, limit: 4 })
    expect(second).toMatchObject({ cursor: 6, hasMore: false })
    expect([...first.changes.messages, ...second.changes.messages].map(message => message.id)).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5'])

    const onlyChats = await feed.readChanges('owner', { since: 0, categories: ['chat'] })
    expect(onlyChats.changes.messages).toEqual([])
    expect(onlyChats.changes.chats).toHaveLength(1)
    expect(onlyChats).toMatchObject({ cursor: 6, hasMore: false })
  })

  it('returns the chat of each message on the page of the message, also when a rename moved the chat row later', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    await chats.batchWriteChats('owner', [chatOf('a', 5)])
    // The rename gives the chat row the highest number, after its five messages.
    await chats.batchWriteChats('owner', [{ id: 'a', title: 'Renamed', messages: [] }])

    // A new device reads from zero in small pages.
    const first = await feed.readChanges('owner', { since: 0, limit: 2 })
    expect(first.changes.messages.map(message => message.id)).toEqual(['a-1', 'a-2'])
    expect(first.changes.chats.map(chat => [chat.id, chat.title])).toEqual([['a', 'Renamed']])

    const pages = [first]
    while (pages.at(-1)!.hasMore)
      pages.push(await feed.readChanges('owner', { since: pages.at(-1)!.cursor, limit: 2 }))
    expect(pages.flatMap(page => page.changes.messages.map(message => message.id))).toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'a-5'])
    // Each page holds the chat once.
    for (const page of pages)
      expect(page.changes.chats.length).toBeLessThanOrEqual(1)
  })

  it('records how far the device was behind and what the page returned, without ids', async () => {
    const chats = createChatService(db)
    const metrics = { feedLag: { record: vi.fn() }, feedItems: { add: vi.fn() }, requests: { add: vi.fn() }, duration: { record: vi.fn() } }
    const feed = createSyncFeedService(db, chats, [], metrics as unknown as SyncMetrics)
    await chats.batchWriteChats('owner', [chatOf('a', 2)])

    const first = await feed.readChanges('owner', { since: 0, surface: 'desktop' })
    await feed.readChanges('owner', { since: first.cursor })

    expect(metrics.feedLag.record.mock.calls).toEqual([
      [3, { 'airi.app.surface': 'desktop', 'airi.sync.read.start': 'initial' }],
      [0, { 'airi.app.surface': 'unknown', 'airi.sync.read.start': 'incremental' }],
    ])
    expect(metrics.feedItems.add.mock.calls).toEqual([
      [1, { 'airi.app.surface': 'desktop', 'airi.sync.change_set': 'chats' }],
      [2, { 'airi.app.surface': 'desktop', 'airi.sync.change_set': 'messages' }],
    ])
  })

  it('stops a page near the size limit and continues on the next page', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    // Each message is about 200 KB, so one page holds four of them.
    await chats.batchWriteChats('owner', [chatOf('big', 6, 'x'.repeat(200 * 1024))])

    const ids: string[] = []
    let since = 0
    let pages = 0
    for (;;) {
      const page = await feed.readChanges('owner', { since })
      ids.push(...page.changes.messages.map(message => message.id))
      since = page.cursor
      pages += 1
      if (!page.hasMore)
        break
    }

    expect(pages).toBe(2)
    expect(ids).toEqual(['big-1', 'big-2', 'big-3', 'big-4', 'big-5', 'big-6'])
  })

  it('gives a change row to each chat and message from before the feed, one time', async () => {
    await db.insert(schema.chats).values({ id: 'old', type: 'bot', title: 'Old chat' })
    await db.insert(schema.chatMembers).values({ chatId: 'old', memberType: 'user', userId: 'owner' })
    await db.insert(schema.messages).values([
      { id: 'old-1', chatId: 'old', senderId: 'owner', role: 'user', seq: 1, content: 'First', mediaIds: [], stickerIds: [] },
      { id: 'old-2', chatId: 'old', senderId: 'owner', role: 'assistant', seq: 2, content: 'Second', mediaIds: [], stickerIds: [] },
    ])
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)

    const first = await feed.readChanges('owner', { since: 0 })
    expect(first.changes.chats.map(chat => chat.id)).toEqual(['old'])
    expect(first.changes.messages.map(message => message.id)).toEqual(['old-1', 'old-2'])
    expect(first.cursor).toBe(3)

    // The second read gives no new numbers to the same items.
    expect((await feed.readChanges('owner', { since: first.cursor })).cursor).toBe(3)
    const [account] = await db.select().from(accountSyncCursors).where(eq(accountSyncCursors.ownerId, 'owner'))
    expect(account.backfilledAt).toBeInstanceOf(Date)
  })

  it('never returns the items of another account, and refuses a cursor that is ahead of the account', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    await chats.batchWriteChats('stranger', [chatOf('theirs', 2)])
    await chats.batchWriteChats('owner', [chatOf('mine', 1)])

    const { changes, cursor } = await feed.readChanges('owner', { since: 0 })
    expect(changes.chats.map(chat => chat.id)).toEqual(['mine'])
    expect(changes.messages.map(message => message.id)).toEqual(['mine-1'])

    await expect(feed.readChanges('owner', { since: cursor + 1 })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('hydrates messages in bounded batches and stops once the response byte budget is reached', async () => {
    const chats = createChatService(db)
    const feed = createSyncFeedService(db, chats)
    const totalMessages = FEED_HYDRATION_BATCH_SIZE + 8
    await chats.batchWriteChats('owner', [chatOf('large', totalMessages, 'x'.repeat(200 * 1024))])

    const readMessagesSpy = vi.spyOn(chats, 'readSyncMessages')
    const page = await feed.readChanges('owner', { since: 0, limit: 1000 })

    expect(page.hasMore).toBe(true)
    expect(page.changes.messages.map(message => message.id)).toEqual(['large-1', 'large-2', 'large-3', 'large-4'])
    expect(readMessagesSpy).toHaveBeenCalledTimes(1)
    expect(readMessagesSpy.mock.calls[0]?.[1].length).toBeLessThanOrEqual(FEED_HYDRATION_BATCH_SIZE)
  })
  it('returns a card write with its fields, and a card deletion as a deleted document', async () => {
    const chats = createChatService(db)
    const cards = createCharacterCardService(db)
    const feed = createSyncFeedService(db, chats, documentFeedSources([{ category: 'character-card', store: cards }]))

    await cards.push('owner', 'card-a', [{ key: '/name', baseRevision: 0, value: 'Iru' }])
    const first = await feed.readChanges('owner', { since: 0 })
    expect(first.changes.characterCards).toEqual([
      { id: 'card-a', revision: 1, deletedAt: null, fields: [{ key: '/name', revision: 1, value: 'Iru' }] },
    ])

    await cards.remove('owner', 'card-a', 1)
    const second = await feed.readChanges('owner', { since: first.cursor })
    expect(second.changes.characterCards).toHaveLength(1)
    expect(second.changes.characterCards?.[0]).toMatchObject({ id: 'card-a', revision: 2, fields: [], deletedAt: expect.anything() })
  })

  it('gives cards from before the feed their change rows at the first read', async () => {
    const chats = createChatService(db)
    const cards = createCharacterCardService(db)
    // The write happens without the feed, as on an instance from before this change.
    const before = createCharacterCardService(db)
    await before.push('owner', 'card-a', [{ key: '/name', baseRevision: 0, value: 'Iru' }])
    await db.delete(accountChanges)
    await db.delete(accountSyncCursors)

    const feed = createSyncFeedService(db, chats, documentFeedSources([{ category: 'character-card', store: cards }]))
    const { changes } = await feed.readChanges('owner', { since: 0 })
    expect((changes.characterCards ?? []).map(card => card.id)).toEqual(['card-a'])
  })

  it('gives an old card its change row although another card of the account already has one', async () => {
    const chats = createChatService(db)
    const cards = createCharacterCardService(db)
    await cards.push('owner', 'card-a', [{ key: '/name', baseRevision: 0, value: 'A' }])
    await cards.push('owner', 'card-b', [{ key: '/name', baseRevision: 0, value: 'B' }])
    // Card B is from before the feed: it has no change row. Card A changed after the deployment.
    await db.delete(accountChanges).where(eq(accountChanges.entityId, 'card-b'))

    const feed = createSyncFeedService(db, chats, documentFeedSources([{ category: 'character-card', store: cards }]))
    const { changes, cursor } = await feed.readChanges('owner', { since: 0 })
    expect((changes.characterCards ?? []).map(card => card.id).sort()).toEqual(['card-a', 'card-b'])

    // A second read records nothing new.
    expect((await feed.readChanges('owner', { since: cursor })).changes.characterCards).toEqual([])
  })

  it('sends a committed card write to the listeners with the cursors of the account', async () => {
    const cards = createCharacterCardService(db)
    const pushes: unknown[] = []
    cards.onSyncPush(push => pushes.push(push))

    await cards.push('owner', 'card-a', [{ key: '/name', baseRevision: 0, value: 'Iru' }])
    // A retried push with the same content stores nothing and sends nothing.
    await cards.push('owner', 'card-a', [{ key: '/name', baseRevision: 0, value: 'Iru' }])

    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatchObject({ userId: 'owner', event: { fromCursor: 0, cursor: 1, changes: { characterCards: [{ id: 'card-a' }] } } })
  })
})
