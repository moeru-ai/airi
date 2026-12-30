import type { Database } from '../../libs/db'
import type { ChatSyncOutcome } from './chats'

import { user as authUsers } from '@proj-airi/auth-shared'
import { asc, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { accountChanges, accountSyncCursors } from '../../schemas/account-changes'
import { attachments } from '../../schemas/attachments'
import { clampLimit, createChatService, resolveSenderId } from './chats'
import { createSyncFeedService } from './sync-feed'

import * as schema from '../../schemas/chats'

describe('resolveSenderId', () => {
  it('returns userId for user role', () => {
    expect(resolveSenderId('user', 'user-123')).toBe('user-123')
  })
  it('returns userId for assistant role', () => {
    expect(resolveSenderId('assistant', 'user-123')).toBe('user-123')
    expect(resolveSenderId('system', 'user-123')).toBeNull()
  })
})

describe('clampLimit', () => {
  it('returns default 100 when no limit', () => {
    expect(clampLimit()).toBe(100)
    expect(clampLimit(undefined)).toBe(100)
  })
  it('returns default 100 for zero or negative', () => {
    expect(clampLimit(0)).toBe(100)
    expect(clampLimit(-5)).toBe(100)
  })
  it('returns limit when within range', () => {
    expect(clampLimit(50)).toBe(50)
    expect(clampLimit(500)).toBe(500)
  })
  it('clamps to max 500', () => {
    expect(clampLimit(501)).toBe(500)
    expect(clampLimit(1000)).toBe(500)
  })
})

describe('pushMessages', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB({ ...schema, attachments, accountChanges, accountSyncCursors })
  })

  it('persists and returns a native reply relation', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })
    await db.insert(schema.messages).values({
      id: 'assistant-1',
      chatId: 'group',
      senderId: 'member',
      role: 'assistant',
      seq: 1,
      content: 'Earlier answer',
      mediaIds: [],
      stickerIds: [],
    })
    const service = createChatService(db)

    await service.pushMessages('member', 'group', [{
      id: 'user-reply',
      role: 'user',
      content: 'My follow-up',
      replyToMessageId: 'assistant-1',
    }])
    const result = await service.pullMessages('member', 'group', 1)

    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toMatchObject({
      id: 'user-reply',
      content: 'My follow-up',
      replyToMessageId: 'assistant-1',
    })
  })

  it('synchronizes descriptors for ready message attachments', async () => {
    const thumbnail = { hash: 'HikOLYh4eXepiHecd/d3eoaAdwh4', width: 640, height: 480 }
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })
    await db.insert(attachments).values({
      id: 'attachment-1',
      ownerId: 'member',
      objectKey: 'attachments/attachment-1/original',
      mimeType: 'image/png',
      size: 4,
      sha256: 'a'.repeat(64),
      thumbnail,
      state: 'ready',
    })
    const service = createChatService(db)

    await service.pushMessages('member', 'group', [{
      id: 'user-image',
      role: 'user',
      content: 'look',
      mediaIds: ['attachment-1'],
    }])
    const result = await service.pullMessages('member', 'group', 0)

    expect(result.messages[0]?.attachments).toEqual([{
      id: 'attachment-1',
      mimeType: 'image/png',
      size: 4,
      thumbnail,
    }])

    await db.update(schema.messages).set({ deletedAt: new Date() })
    const afterDeletion = await service.pullMessages('member', 'group', 0)
    // A deleted message is not returned, so neither its attachments nor its text reach a client.
    expect(afterDeletion.messages).toEqual([])
  })

  it.each([
    { ownerId: 'member', state: 'pending' },
    { ownerId: 'other-user', state: 'ready' },
  ] as const)('rejects attachments with owner $ownerId and state $state', async ({ ownerId, state }) => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })
    await db.insert(attachments).values({
      id: 'attachment-1',
      ownerId,
      objectKey: 'attachments/attachment-1/original',
      mimeType: 'image/png',
      size: 4,
      sha256: 'a'.repeat(64),
      state,
    })
    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [{
      id: 'user-image',
      role: 'user',
      content: 'look',
      mediaIds: ['attachment-1'],
    }])).rejects.toMatchObject({ statusCode: 400, errorCode: 'BAD_REQUEST' })
  })

  it('rejects a member attempt to update another member’s message', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values([
      { chatId: 'group', memberType: 'user', userId: 'author' },
      { chatId: 'group', memberType: 'user', userId: 'member' },
    ])
    await db.insert(schema.messages).values({
      id: 'message',
      chatId: 'group',
      senderId: 'author',
      role: 'user',
      seq: 1,
      content: 'original',
      mediaIds: [],
      stickerIds: [],
    })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [{ id: 'message', role: 'user', content: 'forged' }]))
      .rejects
      .toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN', message: 'Forbidden' })

    const message = await db.query.messages.findFirst({ where: eq(schema.messages.id, 'message') })
    expect(message?.content).toBe('original')
    expect(message?.senderId).toBe('author')
    expect(message?.seq).toBe(1)
  })

  it('rejects an existing message ID from another chat', async () => {
    await db.insert(schema.chats).values([
      { id: 'source', type: 'group' },
      { id: 'target', type: 'group' },
    ])
    await db.insert(schema.chatMembers).values([
      { chatId: 'source', memberType: 'user', userId: 'member' },
      { chatId: 'target', memberType: 'user', userId: 'member' },
    ])
    await db.insert(schema.messages).values({
      id: 'message',
      chatId: 'source',
      senderId: 'member',
      role: 'user',
      seq: 1,
      content: 'source message',
      mediaIds: [],
      stickerIds: [],
    })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'target', [{ id: 'message', role: 'user', content: 'target message' }]))
      .rejects
      .toMatchObject({ statusCode: 409, errorCode: 'CONFLICT', message: 'Message already belongs to another chat' })

    const sourceMessage = await db.query.messages.findFirst({ where: eq(schema.messages.id, 'message') })
    const targetMessages = await db.query.messages.findMany({ where: eq(schema.messages.chatId, 'target') })
    expect(sourceMessage?.content).toBe('source message')
    expect(targetMessages).toHaveLength(0)
  })

  it('allows an author to update their own message', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'author' })
    await db.insert(schema.messages).values({
      id: 'message',
      chatId: 'group',
      senderId: 'author',
      role: 'user',
      seq: 1,
      content: 'original',
      mediaIds: [],
      stickerIds: [],
    })

    const service = createChatService(db)

    await expect(service.pushMessages('author', 'group', [{ id: 'message', role: 'user', content: 'updated' }]))
      .resolves
      .toMatchObject({ seq: 2, fromSeq: 2, toSeq: 2 })

    const message = await db.query.messages.findFirst({ where: eq(schema.messages.id, 'message') })
    expect(message?.content).toBe('updated')
    expect(message?.senderId).toBe('author')
    expect(message?.role).toBe('user')
    expect(message?.chatId).toBe('group')
    expect(message?.seq).toBe(2)
  })

  it('acknowledges an unchanged legacy assistant retry without mutating it', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })
    await db.insert(schema.messages).values({
      id: 'message',
      chatId: 'group',
      senderId: null,
      role: 'assistant',
      seq: 1,
      content: 'original response',
      mediaIds: [],
      stickerIds: [],
    })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [{ id: 'message', role: 'assistant', content: 'original response' }]))
      .resolves
      .toMatchObject({ seq: 1, fromSeq: 2, toSeq: 1 })

    const message = await db.query.messages.findFirst({ where: eq(schema.messages.id, 'message') })
    expect(message?.content).toBe('original response')
    expect(message?.senderId).toBeNull()
    expect(message?.role).toBe('assistant')
    expect(message?.seq).toBe(1)
  })

  it('persists later messages batched with an unchanged legacy assistant retry', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })
    await db.insert(schema.messages).values({
      id: 'legacy-assistant',
      chatId: 'group',
      senderId: null,
      role: 'assistant',
      seq: 1,
      content: 'original response',
      mediaIds: [],
      stickerIds: [],
    })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [
      { id: 'legacy-assistant', role: 'assistant', content: 'original response' },
      { id: 'new-user-message', role: 'user', content: 'next turn' },
    ]))
      .resolves
      .toMatchObject({ seq: 2, fromSeq: 2, toSeq: 2 })

    const messages = await db.query.messages.findMany({
      where: eq(schema.messages.chatId, 'group'),
      orderBy: schema.messages.seq,
    })
    expect(messages).toHaveLength(2)
    expect(messages[0]?.id).toBe('legacy-assistant')
    expect(messages[0]?.seq).toBe(1)
    expect(messages[1]?.id).toBe('new-user-message')
    expect(messages[1]?.senderId).toBe('member')
    expect(messages[1]?.seq).toBe(2)
  })

  it('accepts an assistant message from local-first sync', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [{ id: 'message', role: 'assistant', content: 'response' }]))
      .resolves
      .toMatchObject({ seq: 1, fromSeq: 1, toSeq: 1 })

    const message = await db.query.messages.findFirst({ where: eq(schema.messages.id, 'message') })
    expect(message?.role).toBe('assistant')
    expect(message?.content).toBe('response')
    expect(message?.senderId).toBe('member')
  })

  it('rejects updates to unowned assistant messages', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values([
      { chatId: 'group', memberType: 'user', userId: 'author' },
      { chatId: 'group', memberType: 'user', userId: 'member' },
    ])
    await db.insert(schema.messages).values({
      id: 'message',
      chatId: 'group',
      senderId: null,
      role: 'assistant',
      seq: 1,
      content: 'original response',
      mediaIds: [],
      stickerIds: [],
    })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [{ id: 'message', role: 'assistant', content: 'forged response' }]))
      .rejects
      .toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN', message: 'Forbidden' })

    const message = await db.query.messages.findFirst({ where: eq(schema.messages.id, 'message') })
    expect(message?.content).toBe('original response')
    expect(message?.seq).toBe(1)
  })

  it('rejects roles that are not part of cloud chat sync', async () => {
    await db.insert(schema.chats).values({ id: 'group', type: 'group' })
    await db.insert(schema.chatMembers).values({ chatId: 'group', memberType: 'user', userId: 'member' })

    const service = createChatService(db)

    await expect(service.pushMessages('member', 'group', [{ id: 'message', role: 'system', content: 'local prompt' }]))
      .rejects
      .toMatchObject({ statusCode: 400, errorCode: 'BAD_REQUEST', message: 'Only user and assistant messages can be synchronized' })

    const messages = await db.query.messages.findMany({ where: eq(schema.messages.chatId, 'group') })
    expect(messages).toHaveLength(0)
  })
})

describe('listChats', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB({ ...schema, attachments, accountChanges, accountSyncCursors })
  })

  it('returns the members of each chat of the user', async () => {
    const service = createChatService(db)
    await service.createChat('owner', { id: 'luna-chat', type: 'bot', members: [{ type: 'character', characterId: 'luna' }] })
    await service.createChat('owner', { id: 'sol-chat', type: 'bot', members: [{ type: 'character', characterId: 'sol' }] })
    await service.createChat('stranger', { id: 'other-chat', type: 'bot', members: [{ type: 'character', characterId: 'luna' }] })

    const chats = await service.listChats('owner')

    const characterIdsByChatId = Object.fromEntries(chats.map(chat => [
      chat.id,
      chat.members.filter(member => member.memberType === 'character').map(member => member.characterId),
    ]))
    expect(characterIdsByChatId).toEqual({ 'luna-chat': ['luna'], 'sol-chat': ['sol'] })
  })

  it('returns an empty list for a user without chats', async () => {
    const service = createChatService(db)

    expect(await service.listChats('owner')).toEqual([])
  })
})

describe('batchWriteChats', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB({ ...schema, attachments, accountChanges, accountSyncCursors })
  })

  const kyoto = {
    id: 'kyoto',
    title: 'Three days in Kyoto',
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-10-01T09:10:00.000Z',
    characterId: 'luna',
    messages: [
      { id: 'kyoto-1', role: 'user' as const, content: 'Plan three days in Kyoto.', createdAt: '2026-10-01T09:00:00.000Z' },
      { id: 'kyoto-2', role: 'assistant' as const, content: 'Day one: Fushimi Inari.', createdAt: '2026-10-01T09:01:00.000Z' },
    ],
  }

  it('creates chats with the times of the request, the members, and messages in order', async () => {
    const service = createChatService(db)

    const { records, cursor } = await service.batchWriteChats('owner', [kyoto, { ...kyoto, id: 'empty', characterId: undefined, messages: [] }])

    expect(records).toEqual([{ id: 'kyoto', maxSeq: 2 }, { id: 'empty', maxSeq: 0 }])
    // Two chats and two messages changed.
    expect(cursor).toBe(4)
    const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'kyoto'))
    expect(chat.type).toBe('bot')
    expect(chat.title).toBe('Three days in Kyoto')
    expect(chat.createdAt.toISOString()).toBe('2026-10-01T09:00:00.000Z')
    expect(chat.updatedAt.toISOString()).toBe('2026-10-01T09:10:00.000Z')

    const listed = await service.listChats('owner')
    expect(listed.find(item => item.id === 'kyoto')?.members.map(member => [member.memberType, member.characterId])).toEqual([['user', null], ['character', 'luna']])
    expect(listed.find(item => item.id === 'empty')?.members.map(member => member.memberType)).toEqual(['user'])

    const pulled = await service.pullMessages('owner', 'kyoto', 0)
    expect(pulled.messages.map(message => [message.id, message.role, message.content, message.createdAt])).toEqual([
      ['kyoto-1', 'user', 'Plan three days in Kyoto.', Date.parse('2026-10-01T09:00:00.000Z')],
      ['kyoto-2', 'assistant', 'Day one: Fushimi Inari.', Date.parse('2026-10-01T09:01:00.000Z')],
    ])
    expect(pulled.seq).toBe(2)
  })

  it('stores the attachments of a message, and refuses an attachment of another user', async () => {
    await db.insert(attachments).values([
      { id: 'photo', ownerId: 'owner', objectKey: 'attachments/photo/original', mimeType: 'image/png', size: 4, sha256: 'a'.repeat(64), state: 'ready' },
      { id: 'foreign', ownerId: 'stranger', objectKey: 'attachments/foreign/original', mimeType: 'image/png', size: 4, sha256: 'b'.repeat(64), state: 'ready' },
    ])
    const service = createChatService(db)
    const withPhoto = { ...kyoto, messages: [{ ...kyoto.messages[0], content: '', mediaIds: ['photo'] }, kyoto.messages[1]] }

    await service.batchWriteChats('owner', [withPhoto])

    const pulled = await service.pullMessages('owner', 'kyoto', 0)
    // The message with the image keeps its place before the reply.
    expect(pulled.messages.map(message => [message.id, message.attachments?.map(attachment => attachment.id)])).toEqual([
      ['kyoto-1', ['photo']],
      ['kyoto-2', []],
    ])

    const withForeign = { ...kyoto, id: 'other', messages: [{ ...kyoto.messages[0], id: 'other-1', mediaIds: ['foreign'] }] }
    await expect(service.batchWriteChats('owner', [withForeign])).rejects.toMatchObject({ statusCode: 400 })
    expect(await db.select().from(schema.chats).where(eq(schema.chats.id, 'other'))).toEqual([])
  })

  it('writes nothing for the same request a second time', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [kyoto])

    const first = await db.select().from(accountChanges).orderBy(asc(accountChanges.seq))
    const outcomes: unknown[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))

    const { records, cursor } = await service.batchWriteChats('owner', [kyoto])

    expect(records).toEqual([{ id: 'kyoto', maxSeq: 2 }])
    expect(cursor).toBe(3)
    expect(await db.select().from(schema.messages)).toHaveLength(2)
    // A retry records no change and sends no event.
    expect(await db.select().from(accountChanges).orderBy(asc(accountChanges.seq))).toEqual(first)
    expect(outcomes).toEqual([])
  })

  it('adds only the new messages of a second request for a chat, with the next seq values', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [kyoto])

    const { records } = await service.batchWriteChats('owner', [{
      ...kyoto,
      messages: [kyoto.messages[1], { id: 'kyoto-3', role: 'user' as const, content: 'And day two?', createdAt: '2026-10-01T09:02:00.000Z' }],
    }])

    expect(records).toEqual([{ id: 'kyoto', maxSeq: 3 }])
    const pulled = await service.pullMessages('owner', 'kyoto', 2)
    expect(pulled.messages.map(message => message.id)).toEqual(['kyoto-3'])
  })

  it('stores the server time for a time after it', async () => {
    const service = createChatService(db)
    const before = Date.now()

    await service.batchWriteChats('owner', [{ ...kyoto, updatedAt: '2999-01-01T00:00:00.000Z' }])

    const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'kyoto'))
    expect(chat.updatedAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(chat.updatedAt.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('rejects a chat of another user, a deleted chat, and a message id of another chat', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('stranger', [kyoto])

    await expect(service.batchWriteChats('owner', [kyoto])).rejects.toMatchObject({ statusCode: 403 })
    await expect(service.batchWriteChats('owner', [{ ...kyoto, id: 'copy' }])).rejects.toMatchObject({ statusCode: 409 })
    // The failed request wrote nothing: the transaction also holds the chat row of `copy`.
    expect(await db.select().from(schema.chats).where(eq(schema.chats.id, 'copy'))).toEqual([])

    await service.deleteChat('stranger', 'kyoto')
    await expect(service.batchWriteChats('stranger', [kyoto])).rejects.toMatchObject({ statusCode: 409 })
  })
  it('renames, pins, archives, and stores the client metadata of a chat, and moves its time only forward', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [kyoto])

    await service.batchWriteChats('owner', [{
      id: 'kyoto',
      title: 'Kyoto in autumn',
      pinnedAt: '2026-10-02T00:00:00.000Z',
      archivedAt: '2026-10-03T00:00:00.000Z',
      metadata: { import: { source: 'example', batch: 'b1' } },
      // An upload of old messages names an old time. The chat keeps its later time.
      updatedAt: '2026-09-01T00:00:00.000Z',
      messages: [],
    }])

    const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'kyoto'))
    expect(chat.title).toBe('Kyoto in autumn')
    expect(chat.pinnedAt?.toISOString()).toBe('2026-10-02T00:00:00.000Z')
    expect(chat.archivedAt?.toISOString()).toBe('2026-10-03T00:00:00.000Z')
    expect(chat.metadata).toEqual({ import: { source: 'example', batch: 'b1' } })
    expect(chat.updatedAt.toISOString()).toBe('2026-10-01T09:10:00.000Z')

    await service.batchWriteChats('owner', [{ id: 'kyoto', pinnedAt: null, archivedAt: null, metadata: null, messages: [] }])
    const [cleared] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'kyoto'))
    expect([cleared.pinnedAt, cleared.archivedAt, cleared.metadata]).toEqual([null, null, null])
    expect(cleared.title).toBe('Kyoto in autumn')
  })

  it('keeps the seq of an edited message and of a deleted message, and returns no content of a deleted message', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [kyoto])

    await service.batchWriteChats('owner', [{
      id: 'kyoto',
      messages: [
        { ...kyoto.messages[0], content: 'Plan four days in Kyoto.', extra: { reasoning: 'The user wants one more day.' } },
        { id: 'kyoto-2', deleted: true as const },
      ],
    }])

    const rows = await db.select().from(schema.messages).orderBy(asc(schema.messages.seq))
    expect(rows.map(row => [row.id, row.seq, row.content, row.deletedAt !== null])).toEqual([
      ['kyoto-1', 1, 'Plan four days in Kyoto.', false],
      ['kyoto-2', 2, 'Day one: Fushimi Inari.', true],
    ])
    expect(rows[0].extra).toEqual({ reasoning: 'The user wants one more day.' })
    expect(rows[0].createdAt.toISOString()).toBe('2026-10-01T09:00:00.000Z')

    const [edited, deleted] = await db.transaction(tx => service.readSyncMessages(tx, ['kyoto-1', 'kyoto-2']))
    expect(edited).toMatchObject({ id: 'kyoto-1', seq: 1, content: 'Plan four days in Kyoto.', deletedAt: null })
    expect(deleted).toMatchObject({ id: 'kyoto-2', seq: 2, content: '', attachments: [], extra: null })
    expect(deleted.deletedAt).not.toBeNull()

    // A deleted message stays deleted when an old request arrives again.
    await service.batchWriteChats('owner', [kyoto])
    const [again] = await db.select().from(schema.messages).where(eq(schema.messages.id, 'kyoto-2'))
    expect(again.deletedAt).not.toBeNull()
  })

  it('stores the reply link of a message, and a late message with its own earlier time', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [{ ...kyoto, messages: [kyoto.messages[1]] }])

    // The question arrives after its reply, for example because its image uploaded slowly.
    await service.batchWriteChats('owner', [{ id: 'kyoto', messages: [kyoto.messages[0], { id: 'kyoto-3', role: 'user' as const, content: 'Why there?', replyToMessageId: 'kyoto-2', createdAt: '2026-10-01T09:02:00.000Z' }] }])

    const messages = await db.transaction(tx => service.readSyncMessages(tx, ['kyoto-1', 'kyoto-2', 'kyoto-3']))
    // A client sorts by the time, then by `seq`. The late question then stands before its reply.
    const ordered = [...messages].sort((left, right) => left.createdAt - right.createdAt || left.seq - right.seq)
    expect(ordered.map(message => [message.id, message.seq])).toEqual([['kyoto-1', 2], ['kyoto-2', 1], ['kyoto-3', 3]])
    expect(messages.find(message => message.id === 'kyoto-3')?.replyToMessageId).toBe('kyoto-2')
  })

  it('returns the records in the order of the request, whatever the order of the row locks', async () => {
    const service = createChatService(db)

    const { records } = await service.batchWriteChats('owner', [{ ...kyoto, id: 'zebra' }, { ...kyoto, id: 'apple', messages: [] }])

    expect(records).toEqual([{ id: 'zebra', maxSeq: 2 }, { id: 'apple', maxSeq: 0 }])
  })

  it('answers a request for a chat that another request created in the same moment', async () => {
    const service = createChatService(db)

    // Both requests find no chat. The insert decides which one creates it, and the other one adds nothing.
    const results = await Promise.all([service.batchWriteChats('owner', [kyoto]), service.batchWriteChats('owner', [kyoto])])

    expect(results.map(result => result.records)).toEqual([[{ id: 'kyoto', maxSeq: 2 }], [{ id: 'kyoto', maxSeq: 2 }]])
    expect(await db.select().from(schema.messages)).toHaveLength(2)
    expect(await db.select().from(schema.chatMembers).where(eq(schema.chatMembers.chatId, 'kyoto'))).toHaveLength(2)
  })

  it('deletes a chat, and ignores the deletion of a chat that never arrived', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [kyoto])

    const { records } = await service.batchWriteChats('owner', [{ id: 'kyoto', deleted: true as const, messages: [] }, { id: 'never', deleted: true as const, messages: [] }])

    expect(records).toEqual([{ id: 'kyoto', maxSeq: 0 }, { id: 'never', maxSeq: 0 }])
    expect(await service.listChats('owner')).toEqual([])
    const [chat] = await db.transaction(tx => service.readSyncChats(tx, ['kyoto']))
    expect(chat.deletedAt).not.toBeNull()
    await expect(service.batchWriteChats('stranger', [{ id: 'kyoto', deleted: true as const, messages: [] }])).resolves.toMatchObject({ records: [{ id: 'kyoto' }] })
  })

  it('sends one event with the stored items and the cursor range, and the old payload for the new messages', async () => {
    const service = createChatService(db)
    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))

    await service.batchWriteChats('owner', [kyoto])
    await service.batchWriteChats('owner', [{ id: 'kyoto', messages: [{ id: 'kyoto-3', role: 'user' as const, content: 'And day two?' }] }])

    expect(outcomes).toHaveLength(2)
    const [first, second] = outcomes
    expect(first.pushes).toHaveLength(1)
    expect(first.pushes[0]).toMatchObject({ userId: 'owner', event: { fromCursor: 0, cursor: 3 } })
    expect(first.pushes[0].event.changes.chats.map(chat => chat.id)).toEqual(['kyoto'])
    expect(first.pushes[0].event.changes.messages.map(message => message.id)).toEqual(['kyoto-1', 'kyoto-2'])
    expect(first.newMessages).toMatchObject([{ userIds: ['owner'], payload: { chatId: 'kyoto', fromSeq: 1, toSeq: 2 } }])

    // The second event starts where the first one ended, so a client finds no gap.
    expect(second.pushes[0]).toMatchObject({ event: { fromCursor: 3, cursor: 4 } })
    expect(second.pushes[0].event.changes.chats).toEqual([])
    expect(second.newMessages[0].payload.messages.map(message => message.id)).toEqual(['kyoto-3'])
  })
})

describe('change records of the socket and chat routes', () => {
  let db: Database

  beforeEach(async () => {
    db = await mockDB({ ...schema, user: authUsers, attachments, accountChanges, accountSyncCursors })
    await db.insert(authUsers).values([
      { id: 'owner', name: 'Owner', email: 'owner@example.com', emailVerified: true },
      { id: 'guest', name: 'Guest', email: 'guest@example.com', emailVerified: true },
    ])
  })

  it('records a message that arrives through chat:send-messages, and each change of a chat row', async () => {
    const service = createChatService(db)
    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))

    const chat = await service.createChat('owner', { id: 'c1', type: 'bot', members: [{ type: 'character', characterId: 'luna' }] })
    await service.pushMessages('owner', chat.id, [{ id: 'm1', role: 'user', content: 'Hello' }])
    await service.updateChat('owner', chat.id, { title: 'Greetings' })
    await service.deleteChat('owner', chat.id)

    const rows = await db.select().from(accountChanges).orderBy(asc(accountChanges.seq))
    // One row for each item, with the number of its last change.
    expect(rows.map(row => [row.category, row.entityId, row.parentId])).toEqual([['message', 'm1', 'c1'], ['chat', 'c1', null]])
    expect(outcomes.map(outcome => [outcome.pushes[0].event.fromCursor, outcome.pushes[0].event.cursor])).toEqual([[0, 1], [1, 3], [3, 4], [4, 5]])
    expect(outcomes.at(-1)?.pushes[0].event.changes.chats[0].deletedAt).not.toBeNull()
  })

  it('creates a chat only with existing user members, each once', async () => {
    const service = createChatService(db)

    // A made-up id would get a change row for each write of the chat.
    await expect(service.createChat('owner', { id: 'fake', members: [{ type: 'user', userId: 'ghost' }] })).rejects.toMatchObject({ statusCode: 404 })
    await expect(service.createChat('owner', { id: 'no-id', members: [{ type: 'user' }] })).rejects.toMatchObject({ statusCode: 400 })
    expect(await db.select().from(schema.chats)).toEqual([])

    await service.createChat('owner', { id: 'twice', members: [{ type: 'user', userId: 'guest' }, { type: 'user', userId: 'guest' }, { type: 'user', userId: 'owner' }] })
    const members = await db.select().from(schema.chatMembers).where(eq(schema.chatMembers.chatId, 'twice'))
    expect(members.map(member => member.userId).sort()).toEqual(['guest', 'owner'])
  })

  it('answers a create with a taken id as a conflict and keeps the first chat', async () => {
    const service = createChatService(db)
    await service.createChat('owner', { id: 'retried', type: 'bot', title: 'First' })

    await expect(service.createChat('owner', { id: 'retried', type: 'bot', title: 'Again' })).rejects.toMatchObject({ statusCode: 409 })
    await expect(service.createChat('guest', { id: 'retried', type: 'bot' })).rejects.toMatchObject({ statusCode: 409 })

    const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'retried'))
    expect(chat.title).toBe('First')
    const members = await db.select().from(schema.chatMembers).where(eq(schema.chatMembers.chatId, 'retried'))
    expect(members.map(member => member.userId)).toEqual(['owner'])
  })

  it('refuses a write that records more changes over the members than the limit, and stores nothing of it', async () => {
    const service = createChatService(db, null, { maxChangeRowsPerWrite: async () => 10 })
    await service.createChat('owner', { id: 'shared', type: 'group', members: [{ type: 'user', userId: 'guest' }] })
    const before = await db.select().from(accountChanges)

    // Two members: each message records two rows, so six messages and the chat row are over ten rows.
    const count = 6
    const messages = Array.from({ length: count }, (_, index) => ({ id: `m${index}`, role: 'user' as const, content: 'x' }))
    await expect(service.batchWriteChats('owner', [{ id: 'shared', messages }])).rejects.toMatchObject({ statusCode: 413 })

    expect(await db.select().from(accountChanges)).toHaveLength(before.length)
    expect(await db.select().from(schema.messages).where(eq(schema.messages.chatId, 'shared'))).toEqual([])
  })

  it('gives a new user member the messages from before lazily in pages, rejects unknown users, and refuses a member over the limit', async () => {
    const service = createChatService(db)
    await service.createChat('owner', { id: 'shared', type: 'group' })
    await service.pushMessages('owner', 'shared', [
      { id: 'm1', role: 'user', content: 'Hello' },
      { id: 'm2', role: 'user', content: 'Second' },
      { id: 'm3', role: 'user', content: 'Third' },
    ])
    const feed = createSyncFeedService(db, service)
    // The guest read the feed before the chat existed for them, so no later read gives old items a change row.
    await feed.readChanges('guest', { since: 0 })

    // Unknown user ids cannot be added or trigger backfill writes.
    await expect(service.addMember('owner', 'shared', { type: 'user', userId: 'ghost' })).rejects.toMatchObject({ statusCode: 404 })

    const outcomes: ChatSyncOutcome[] = []
    const stop = service.onSyncOutcome(outcome => outcomes.push(outcome))
    await service.addMember('owner', 'shared', { type: 'user', userId: 'guest' })
    stop()

    // Only the new member gets the history. The owner has it, and gets one change for the chat row.
    const ownerPush = outcomes[0].pushes.find(push => push.userId === 'owner')
    const guestPush = outcomes[0].pushes.find(push => push.userId === 'guest')
    expect(ownerPush?.event.cursor).toBe(ownerPush!.event.fromCursor + 1)
    expect(ownerPush?.event.changes.messages).toEqual([])
    // The history can be long, so addMember writes no message change rows up front; the guest's feed backfills lazily.
    expect(guestPush?.withoutContent).toBe(true)
    const guestRowsRightAfterAdd = await db.select().from(accountChanges).where(eq(accountChanges.ownerId, 'guest'))
    expect(guestRowsRightAfterAdd.map(row => [row.category, row.entityId])).toEqual([['chat', 'shared']])

    // Reading with a small page limit backfills and delivers all historical messages across bounded pages.
    const seenChats: string[] = []
    const seenMessages: string[] = []
    let since = 0
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await feed.readChanges('guest', { since, limit: 2 })
      seenChats.push(...page.changes.chats.map(chat => chat.id))
      seenMessages.push(...page.changes.messages.map(message => message.id))
      since = page.cursor
      if (!page.hasMore)
        break
    }
    // Each page with messages carries their chat.
    expect([...new Set(seenChats)]).toEqual(['shared'])
    expect(seenMessages).toEqual(['m1', 'm2', 'm3'])

    for (let count = 2; count < 50; count += 1)
      await service.addMember('owner', 'shared', { type: 'character', characterId: `character-${count}` })
    await expect(service.addMember('owner', 'shared', { type: 'character', characterId: 'one-too-many' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('records a shared-chat change for surviving members when a member deletes their account', async () => {
    const service = createChatService(db)
    const feed = createSyncFeedService(db, service)
    await service.createChat('owner', { id: 'shared', type: 'group', title: 'Plans', members: [{ type: 'user', userId: 'guest' }] })
    const { cursor } = await feed.readChanges('owner', { since: 0 })

    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))
    await service.deleteAllForUser('guest')

    const ownerPush = outcomes[0]?.pushes.find(push => push.userId === 'owner')
    expect(ownerPush?.event.changes.chats[0]?.id).toBe('shared')
    expect(ownerPush?.event.changes.chats[0]?.members.map(member => member.userId)).toEqual(['owner'])

    const { changes } = await feed.readChanges('owner', { since: cursor })
    expect(changes.chats.map(chat => chat.id)).toEqual(['shared'])
    expect(changes.chats[0].members.map(member => member.userId)).toEqual(['owner'])
  })

  it('deletes an account in more shared chats than one write can record, in bounded writes', async () => {
    // The five chats record five rows for the owner. One write of all of them is over the limit of four.
    const service = createChatService(db, null, { maxChangeRowsPerWrite: async () => 4 })
    const feed = createSyncFeedService(db, service)
    const chatIds = Array.from({ length: 5 }, (_, index) => `shared-${index}`)
    for (const id of chatIds)
      await service.createChat('owner', { id, type: 'group', members: [{ type: 'user', userId: 'guest' }] })
    const { cursor } = await feed.readChanges('owner', { since: 0 })

    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))
    await service.deleteAllForUser('guest')

    expect(outcomes).toHaveLength(5)
    expect(await db.select().from(schema.chatMembers).where(eq(schema.chatMembers.userId, 'guest'))).toEqual([])
    const { changes } = await feed.readChanges('owner', { since: cursor })
    expect(changes.chats.map(chat => chat.id).sort()).toEqual(chatIds)
  })

  it('tells the devices of a removed user to drop the chat, and gives them nothing of it', async () => {
    const service = createChatService(db)
    const feed = createSyncFeedService(db, service)
    await service.createChat('owner', { id: 'shared', type: 'group', title: 'Plans', members: [{ type: 'user', userId: 'guest' }] })
    await service.pushMessages('owner', 'shared', [{ id: 'm1', role: 'user', content: 'Hello' }])
    const { cursor } = await feed.readChanges('guest', { since: 0 })
    const [guestMember] = (await service.getMembers('shared')).filter(member => member.userId === 'guest')
    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))

    await service.removeMember('owner', 'shared', guestMember.id)

    const guestPush = outcomes[0].pushes.find(push => push.userId === 'guest')
    expect(guestPush?.event.changes.chats).toMatchObject([{ id: 'shared', title: null, members: [] }])
    expect(guestPush?.event.changes.chats[0].deletedAt).not.toBeNull()
    const { changes } = await feed.readChanges('guest', { since: cursor })
    expect(changes.chats).toMatchObject([{ id: 'shared', title: null, members: [] }])
    expect(changes.chats[0].deletedAt).not.toBeNull()
    expect(changes.messages).toEqual([])
    // A later write of the chat does not reach the removed user.
    await service.pushMessages('owner', 'shared', [{ id: 'm2', role: 'user', content: 'Still here' }])
    expect((await feed.readChanges('guest', { since: 0 })).changes.messages).toEqual([])
  })

  it('does not return a deleted message to a client from before the change feed', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [{ id: 'c1', messages: [{ id: 'm1', role: 'user', content: 'Secret' }, { id: 'm2', role: 'user', content: 'Kept' }] }])
    await service.batchWriteChats('owner', [{ id: 'c1', messages: [{ id: 'm1', deleted: true }] }])

    const pulled = await service.pullMessages('owner', 'c1', 0)

    expect(pulled.messages.map(message => [message.id, message.content])).toEqual([['m2', 'Kept']])
    expect(pulled.seq).toBe(2)
  })

  it('records a change for each user member of a chat', async () => {
    const service = createChatService(db)
    await service.createChat('owner', { id: 'shared', type: 'group', members: [{ type: 'user', userId: 'guest' }] })

    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))
    await service.pushMessages('owner', 'shared', [{ id: 'm1', role: 'user', content: 'Hello' }])

    expect(outcomes[0].pushes.map(push => push.userId)).toEqual(['guest', 'owner'])
  })

  it('chunks attachment verification and descriptor lookups across large batches', async () => {
    const ids = ['att-1', 'att-2', 'att-3', 'att-4', 'att-5']
    await db.insert(attachments).values(ids.map((id, index) => ({
      id,
      ownerId: 'owner',
      objectKey: `attachments/${id}/original`,
      mimeType: 'image/png',
      size: index + 1,
      sha256: String(index + 1).repeat(64),
      state: 'ready' as const,
    })))

    const service = createChatService(db, null, { inChunkSize: 2 })
    const outcomes: ChatSyncOutcome[] = []
    service.onSyncOutcome(outcome => outcomes.push(outcome))

    await service.batchWriteChats('owner', [{
      id: 'chunked',
      messages: [
        { id: 'm1', role: 'user', content: 'first', mediaIds: ['att-1', 'att-2', 'att-3'] },
        { id: 'm2', role: 'user', content: 'second', mediaIds: ['att-3', 'att-4', 'att-5'] },
      ],
    }])

    const pushed = outcomes[0]?.pushes[0]?.event.changes.messages ?? []
    expect(pushed.map(message => message.attachments.map(att => att.id))).toEqual([
      ['att-1', 'att-2', 'att-3'],
      ['att-3', 'att-4', 'att-5'],
    ])

    const pulled = await service.pullMessages('owner', 'chunked', 0)
    expect(pulled.messages.map(message => message.attachments?.map(att => att.id))).toEqual([
      ['att-1', 'att-2', 'att-3'],
      ['att-3', 'att-4', 'att-5'],
    ])

    await expect(service.batchWriteChats('owner', [{
      id: 'chunked',
      messages: [{ id: 'm3', role: 'user', content: 'bad', mediaIds: ['att-1', 'att-2', 'missing'] }],
    }])).rejects.toMatchObject({ statusCode: 400 })
  })
})
