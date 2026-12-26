import type { SyncMessage } from '@proj-airi/server-sdk-shared/v2'

import type { ChatHistoryItem } from '../../types/chat'
import type { AccountSyncableMessage } from './sync-projection'

import { describe, expect, it } from 'vitest'

import { chatMetadataOf, hashOfRemoteChat, hashOfRemoteMessage, importOriginOf, isAccountSyncableMessage, messageExtraOf, projectChat, projectMessage, remoteMessageToLocal, stableStringify } from './sync-projection'

const reply: AccountSyncableMessage = {
  id: 'a1',
  role: 'assistant',
  content: 'It is sunny.',
  slices: [
    { type: 'tool-call', toolCall: { toolCallId: 't1', toolName: 'weather', args: '{}', toolCallType: 'function' } },
    { type: 'text', text: 'It is sunny.' },
  ],
  tool_results: [{ id: 't1', result: 'sunny' }],
  categorization: { speech: 'It is sunny.', reasoning: 'The user asked for the weather.' },
  createdAt: 1000,
}

function remoteOf(projected: Awaited<ReturnType<typeof projectMessage>>, fields: Partial<SyncMessage> = {}): SyncMessage {
  const batch = projected!.batch
  return {
    id: batch.id,
    chatId: 'c1',
    senderId: 'owner',
    role: batch.role,
    content: batch.content,
    attachments: (batch.mediaIds ?? []).map(id => ({ id, mimeType: 'image/png', size: 4 })),
    replyToMessageId: batch.replyToMessageId ?? null,
    // The account returns the keys of stored JSON in its own order.
    extra: batch.extra ? JSON.parse(stableStringify(batch.extra)) : null,
    seq: 1,
    createdAt: Date.parse(batch.createdAt!),
    updatedAt: 5000,
    deletedAt: null,
    ...fields,
  }
}

describe('message projection', () => {
  it('syncs user messages and each reply, and keeps run records and recordings on the device', () => {
    const syncable = (message: ChatHistoryItem) => isAccountSyncableMessage(message)
    expect(syncable({ id: 'u1', role: 'user', content: 'Hi' })).toBe(true)
    expect(syncable({ ...reply, interrupted: true })).toBe(true)
    expect(syncable({ id: 'e1', role: 'error', content: 'Failed' })).toBe(false)
    expect(syncable({ id: 's1', role: 'system', content: 'Prompt' })).toBe(false)
    expect(syncable({ role: 'user', content: 'No id' })).toBe(false)
    expect(syncable({ id: 'u2', role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'x', format: 'wav' } }] })).toBe(false)
  })

  it('puts the thinking text and the tool calls of a reply in extra, and nothing for a plain reply', () => {
    expect(messageExtraOf(reply)).toEqual({
      slices: reply.slices,
      toolResults: reply.tool_results,
      reasoning: 'The user asked for the weather.',
    })
    expect(messageExtraOf({ id: 'a2', role: 'assistant', content: 'Hi', slices: [{ type: 'text', text: 'Hi' }], tool_results: [] })).toBeUndefined()
  })

  it('gives the same hash to a local message and to the account message with the same content', async () => {
    const projected = await projectMessage('owner', reply, 0)
    const remote = remoteOf(projected)

    expect(await hashOfRemoteMessage(remote)).toBe(projected!.hash)
    // The time is not compared: the server changes a time in the future.
    expect(await hashOfRemoteMessage({ ...remote, createdAt: 1, updatedAt: 2 })).toBe(projected!.hash)
    expect(await hashOfRemoteMessage({ ...remote, content: 'It rains.' })).not.toBe(projected!.hash)
  })

  it('builds a local message from an account message that projects to the same hash again', async () => {
    const projected = await projectMessage('owner', reply, 0)
    const remote = remoteOf(projected)

    const local = remoteMessageToLocal(remote, new Map())

    expect(local).toMatchObject({ id: 'a1', role: 'assistant', slices: reply.slices, tool_results: reply.tool_results, categorization: { reasoning: 'The user asked for the weather.' }, createdAt: 1000 })
    expect((await projectMessage('owner', local as AccountSyncableMessage, 0))!.hash).toBe(projected!.hash)
  })

  it('gives a plain message that came from the account the hash of that account message', async () => {
    const remote: SyncMessage = { id: 'a3', chatId: 'c1', senderId: 'owner', role: 'assistant', content: 'Hello', attachments: [], replyToMessageId: 'u1', extra: null, seq: 2, createdAt: 2000, updatedAt: 2000, deletedAt: null }

    const local = remoteMessageToLocal(remote, new Map())

    expect((await projectMessage('owner', local as AccountSyncableMessage, 0))!.hash).toBe(await hashOfRemoteMessage(remote))
  })

  it('uses the time of the session for a message without a time, and leaves out a message with nothing to send', async () => {
    const projected = await projectMessage('owner', { id: 'u1', role: 'user', content: 'Hi' }, Date.parse('2026-10-01T09:00:00.000Z'))
    expect(projected!.batch).toEqual({ id: 'u1', role: 'user', content: 'Hi', createdAt: '2026-10-01T09:00:00.000Z' })
    expect(await projectMessage('owner', { id: 'u2', role: 'user', content: '' }, 0)).toBeUndefined()
  })
})

describe('chat projection', () => {
  const meta = { sessionId: 'c1', userId: 'owner', characterId: 'luna', title: 'Kyoto', createdAt: 1000, updatedAt: 2000, pinnedAt: 1500, imported: { source: 'chatgpt', batchId: 'b1' } }

  it('sends the import mark as client metadata and reads it back', async () => {
    const { fields } = await projectChat(meta)

    expect(fields).toMatchObject({ id: 'c1', title: 'Kyoto', characterId: 'luna', pinnedAt: new Date(1500).toISOString(), archivedAt: null, metadata: { import: { source: 'chatgpt', batchId: 'b1' } } })
    expect(importOriginOf(fields.metadata)).toEqual({ source: 'chatgpt', batchId: 'b1' })
    expect(chatMetadataOf({})).toBeNull()
    expect(importOriginOf({ other: 1 })).toBeUndefined()
  })

  it('gives the same hash to a session and to the account chat with the same title, marks, and metadata', async () => {
    const { fields, hash } = await projectChat(meta)
    const remote = { id: 'c1', type: 'bot' as const, title: 'Kyoto', members: [], pinnedAt: fields.pinnedAt, archivedAt: null, metadata: fields.metadata, createdAt: fields.createdAt, updatedAt: '2030-01-01T00:00:00.000Z', deletedAt: null }

    expect(await hashOfRemoteChat(remote)).toBe(hash)
    expect(await hashOfRemoteChat({ ...remote, title: 'Osaka' })).not.toBe(hash)
    expect(await hashOfRemoteChat({ ...remote, pinnedAt: null })).not.toBe(hash)
  })
})

describe('stableStringify', () => {
  it('gives one text for objects with the same keys in another order', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { f: 2, e: 1 }], c: undefined } })).toBe('{"a":{"d":[1,{"e":1,"f":2}]},"b":1}')
  })
})
