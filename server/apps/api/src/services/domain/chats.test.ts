import type { Database } from '../../libs/db'

import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../libs/mock-db'
import { attachments } from '../../schemas/attachments'
import { clampLimit, createChatService, resolveSenderId } from './chats'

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
    db = await mockDB({ ...schema, attachments })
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
    expect(afterDeletion.messages[0]?.attachments).toEqual([])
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
    db = await mockDB({ ...schema, attachments })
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
    db = await mockDB({ ...schema, attachments })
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

    const records = await service.batchWriteChats('owner', [kyoto, { ...kyoto, id: 'empty', characterId: undefined, messages: [] }])

    expect(records).toEqual([{ id: 'kyoto', maxSeq: 2 }, { id: 'empty', maxSeq: 0 }])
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

    const records = await service.batchWriteChats('owner', [{ ...kyoto, title: 'Another title' }])

    expect(records).toEqual([{ id: 'kyoto', maxSeq: 2 }])
    const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, 'kyoto'))
    expect(chat.title).toBe('Three days in Kyoto')
    expect(await db.select().from(schema.messages)).toHaveLength(2)
  })

  it('adds only the new messages of a second request for a chat, with the next seq values', async () => {
    const service = createChatService(db)
    await service.batchWriteChats('owner', [kyoto])

    const records = await service.batchWriteChats('owner', [{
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
})
