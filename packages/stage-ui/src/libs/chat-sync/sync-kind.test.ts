import type { BatchWriteChatsRequestInput, SyncChat, SyncMessage } from '@proj-airi/server-sdk-shared/v2'

import type { ChatSyncState } from '../../database/repos/account-sync.repo'
import type { ChatHistoryItem } from '../../types/chat'
import type { ChatSessionMeta, ChatSessionRecord } from '../../types/chat-session'
import type { ChatSyncHost } from './sync-kind'

import { describe, expect, it, vi } from 'vitest'

import { uploadCloudAttachment } from './attachments'
import { HttpResponseError } from './http-response'
import { createChatSyncKind } from './sync-kind'

vi.mock('./attachments', async importOriginal => ({
  ...await importOriginal<typeof import('./attachments')>(),
  uploadCloudAttachment: vi.fn(async (attachmentId: string) => attachmentId),
}))

const context = { userId: 'owner', isCurrent: () => true }

function metaOf(sessionId: string, fields: Partial<ChatSessionMeta> = {}): ChatSessionMeta {
  return { sessionId, userId: 'owner', characterId: 'luna', createdAt: 1000, updatedAt: 2000, ...fields }
}

function userMessage(id: string, content: string, createdAt: number): ChatHistoryItem {
  return { id, role: 'user', content, createdAt }
}

function remoteMessage(id: string, content: string, createdAt: number, fields: Partial<SyncMessage> = {}): SyncMessage {
  return { id, chatId: 'c1', senderId: 'owner', role: 'user', content, attachments: [], replyToMessageId: null, extra: null, seq: 1, createdAt, updatedAt: createdAt, deletedAt: null, ...fields }
}

function remoteChat(id: string, fields: Partial<SyncChat> = {}): SyncChat {
  return {
    id,
    type: 'bot',
    title: null,
    members: [{ memberType: 'user', userId: 'owner', characterId: null }, { memberType: 'character', userId: null, characterId: 'luna' }],
    pinnedAt: null,
    archivedAt: null,
    metadata: null,
    createdAt: new Date(1000).toISOString(),
    updatedAt: new Date(2000).toISOString(),
    deletedAt: null,
    ...fields,
  }
}

function setup(records: ChatSessionRecord[] = []) {
  const sessions = new Map(records.map(record => [record.meta.sessionId, structuredClone(record)]))
  const chatStates = new Map<string, ChatSyncState>()
  const deletedChats: string[] = []
  const requests: BatchWriteChatsRequestInput[] = []
  const refuse = new Map<string, number>()
  const removed: string[] = []
  let enabled = true
  const hooks: { afterRead?: () => void, beforeUpdate?: () => void } = {}
  let redaction = new AbortController()
  function invalidate() {
    redaction.abort()
    redaction = new AbortController()
  }

  const host: ChatSyncHost = {
    redactionSignal: () => redaction.signal,
    sessionMetas: userId => [...sessions.values()].map(record => record.meta).filter(meta => meta.userId === userId),
    async readSession(sessionId) {
      const record = structuredClone(sessions.get(sessionId))
      hooks.afterRead?.()
      return record
    },
    async updateSession(sessionId, change) {
      hooks.beforeUpdate?.()
      const next = change(structuredClone(sessions.get(sessionId)))
      if (next)
        sessions.set(sessionId, next)
    },
    async removeSession(sessionId) {
      sessions.delete(sessionId)
      removed.push(sessionId)
    },
    async markChanged(sessionId) {
      const record = sessions.get(sessionId)
      if (record)
        record.meta.syncDirty = (record.meta.syncDirty ?? 0) + 1
    },
    async markPushed(sessionId, revision, sentDeletions) {
      const record = sessions.get(sessionId)
      if (!record)
        return
      record.meta.cloudChatId = sessionId
      if (record.meta.syncDirty === revision)
        delete record.meta.syncDirty
      const remaining = (record.meta.deletedMessageIds ?? []).filter(id => !sentDeletions.includes(id))
      if (remaining.length > 0)
        record.meta.deletedMessageIds = remaining
      else
        delete record.meta.deletedMessageIds
    },
    deletedChatIds: async () => [...deletedChats],
    async forgetDeletedChats(_userId, chatIds) {
      for (const id of chatIds)
        deletedChats.splice(deletedChats.indexOf(id), 1)
    },
    staysLocal: meta => Boolean(meta.hidden),
  }

  const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as BatchWriteChatsRequestInput
    const status = body.chats.map(chat => refuse.get(chat.id)).find(value => value !== undefined)
    if (status)
      return Response.json({ error: 'REFUSED', message: 'Refused' }, { status })
    requests.push(body)
    return Response.json({ records: body.chats.map(chat => ({ id: chat.id, maxSeq: chat.messages?.length ?? 0 })), cursor: requests.length })
  })

  const kind = createChatSyncKind({
    host,
    states: {
      getChatState: async (_userId, chatId) => structuredClone(chatStates.get(chatId) ?? { messages: {} }),
      async saveChatState(_userId, chatId, state) {
        chatStates.set(chatId, structuredClone(state))
      },
      async removeChatState(_userId, chatId) {
        chatStates.delete(chatId)
      },
      async clearChatStates() {
        chatStates.clear()
      },
    },
    serverUrl: 'https://api.example.com',
    fetch: fetchMock,
    isEnabled: () => enabled,
  })

  /** A local save of the session, as the session store does it. */
  function edit(sessionId: string, change: (record: ChatSessionRecord) => void) {
    const record = sessions.get(sessionId)!
    change(record)
    record.meta.syncDirty = (record.meta.syncDirty ?? 0) + 1
  }

  return { kind, sessions, chatStates, deletedChats, requests, refuse, removed, fetchMock, hooks, edit, invalidate, setEnabled: (value: boolean) => enabled = value }
}

describe('chat sync push', () => {
  it('cancels a request waiting for credentials and leaves the edited chat pending', async () => {
    const { kind, fetchMock, requests, edit, chatStates, invalidate } = setup([{
      meta: metaOf('c1', { syncDirty: 1, cloudChatId: 'c1' }),
      messages: [userMessage('m1', 'Monday, cost 5000', 1000)],
    }])
    const send = fetchMock.getMockImplementation()!
    fetchMock.mockImplementationOnce(async (input, init) => {
      invalidate()
      edit('c1', record => record.messages[0] = userMessage('m1', 'Monday', 1000))
      init?.signal?.throwIfAborted()
      return send(input, init)
    })

    const result = await kind.push(context)
    expect(requests).toEqual([])
    expect(chatStates.has('c1')).toBe(false)
    expect(result.pending).toBe(1)
    await kind.push(context)
    expect(requests[0].chats[0].messages).toMatchObject([{ id: 'm1', content: 'Monday' }])
  })

  it('stops a split batch when the owner edits a later part', async () => {
    const { kind, fetchMock, requests, edit, chatStates } = setup([{
      meta: metaOf('c1'),
      messages: [userMessage('m1', 'x'.repeat(310_000), 1000), userMessage('m2', '5000'.repeat(75_000), 1100)],
    }])
    const send = fetchMock.getMockImplementation()!
    fetchMock.mockImplementationOnce(async (input, init) => {
      edit('c1', record => record.messages[1] = userMessage('m2', 'Monday', 1100))
      return send(input, init)
    })

    const result = await kind.push(context)
    expect(requests).toHaveLength(1)
    expect(requests[0].chats[0].messages).toMatchObject([{ id: 'm1' }])
    expect(chatStates.has('c1')).toBe(false)
    expect(result.pending).toBe(1)
    await kind.push(context)
    expect(requests[1].chats[0].messages).toMatchObject([{ id: 'm1' }, { id: 'm2', content: 'Monday' }])
  })

  it('discards a snapshot changed during image upload and sends the edited text on the next push', async () => {
    const image: ChatHistoryItem = { id: 'img', role: 'user', content: [{ type: 'image_url', image_url: { url: `airi-asset:${'a'.repeat(64)}` } }], createdAt: 1100 }
    const { kind, fetchMock, requests, edit, chatStates } = setup([{
      meta: metaOf('c1', { syncDirty: 1, cloudChatId: 'c1' }),
      messages: [userMessage('m1', 'Monday, cost 5000', 1000), image],
    }])
    vi.mocked(uploadCloudAttachment).mockImplementationOnce(async (id) => {
      edit('c1', record => record.messages[0] = userMessage('m1', 'Monday', 1000))
      return id
    })

    const result = await kind.push(context)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(chatStates.has('c1')).toBe(false)
    expect(result.pending).toBe(1)
    await kind.push(context)
    expect(requests[0].chats[0].messages).toMatchObject([{ id: 'm1', content: 'Monday' }, { id: 'img' }])
  })

  it('checks revisions again before retrying each chat of a refused batch', async () => {
    const { kind, fetchMock, requests, edit, chatStates } = setup([
      { meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000)] },
      { meta: metaOf('c2'), messages: [userMessage('m2', 'Monday, cost 5000', 1000)] },
    ])
    fetchMock.mockImplementationOnce(async () => {
      edit('c2', record => record.messages[0] = userMessage('m2', 'Monday', 1000))
      return Response.json({ error: 'REFUSED', message: 'Refused' }, { status: 413 })
    })

    const result = await kind.push(context)
    expect(requests.map(request => request.chats[0].id)).toEqual(['c1'])
    expect(chatStates.has('c2')).toBe(false)
    expect(result.pending).toBe(1)
    await kind.push(context)
    expect(requests[1].chats[0].messages).toMatchObject([{ id: 'm2', content: 'Monday' }])
  })

  it('sends a session that the account never got with its messages and their times, one time', async () => {
    const { kind, sessions, requests } = setup([{
      meta: metaOf('c1', { title: 'Kyoto', pinnedAt: 1500, imported: { source: 'chatgpt', batchId: 'b1' } }),
      messages: [userMessage('m1', 'Plan Kyoto', 1000), { id: 'e1', role: 'error', content: 'Stays here' }, userMessage('m2', 'And Osaka', 1100)],
    }])

    expect(await kind.push(context)).toEqual({ pending: 0, refused: [] })

    expect(requests).toHaveLength(1)
    expect(requests[0].chats[0]).toMatchObject({
      id: 'c1',
      title: 'Kyoto',
      characterId: 'luna',
      pinnedAt: new Date(1500).toISOString(),
      metadata: { import: { source: 'chatgpt', batchId: 'b1' } },
    })
    expect(requests[0].chats[0].messages).toEqual([
      { id: 'm1', role: 'user', content: 'Plan Kyoto', createdAt: new Date(1000).toISOString() },
      { id: 'm2', role: 'user', content: 'And Osaka', createdAt: new Date(1100).toISOString() },
    ])
    expect(sessions.get('c1')!.meta).toMatchObject({ cloudChatId: 'c1' })

    await kind.push(context)
    expect(requests).toHaveLength(1)
  })

  it('sends only the changed message and the deletion after a local edit', async () => {
    const { kind, requests, edit } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000), userMessage('m2', 'Two', 1100), userMessage('m3', 'Three', 1200)] }])
    await kind.push(context)

    edit('c1', (record) => {
      record.messages[0] = userMessage('m1', 'One, edited', 1000)
      record.messages.splice(1, 1)
      // The session store records a deletion of the user.
      record.meta.deletedMessageIds = ['m2']
    })
    await kind.push(context)

    expect(requests[1].chats[0].messages).toEqual([
      { id: 'm1', role: 'user', content: 'One, edited', createdAt: new Date(1000).toISOString() },
      { id: 'm2', deleted: true },
    ])
  })

  it('sends no deletion for a provisional cut of a retry, and keeps the account copy until it settles', async () => {
    const { kind, sessions, requests, edit } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000), userMessage('m2', 'Two', 1100)] }])
    await kind.push(context)

    // A retry removed m2 before the account took its new turn. The retry can still restore it.
    edit('c1', (record) => {
      record.messages.splice(1, 1)
      record.meta.provisionalDeletedMessageIds = ['m2']
    })
    const result = await kind.push(context)
    expect(requests.flatMap(request => request.chats.flatMap(chat => chat.messages ?? []))).not.toContainEqual(expect.objectContaining({ deleted: true }))
    expect(result.rereadFromStart).toBeUndefined()

    // A feed page with the message does not bring it back during the retry.
    await kind.apply({ chats: [], messages: [remoteMessage('m2', 'Two, edited', 1100)] }, context)
    expect(sessions.get('c1')!.messages.map(message => message.id)).toEqual(['m1'])

    // The accepted retry makes the cut a deletion.
    edit('c1', (record) => {
      delete record.meta.provisionalDeletedMessageIds
      record.meta.deletedMessageIds = ['m2']
    })
    await kind.push(context)
    expect(requests.at(-1)!.chats[0].messages).toContainEqual({ id: 'm2', deleted: true })
  })

  it('sends no deletion for messages that the device lost, and asks for a read from the start', async () => {
    const { kind, sessions, requests, edit } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000), userMessage('m2', 'Two', 1100)] }])
    await kind.push(context)

    // The browser lost the stored messages, for example after a cleared site storage. No deletion record exists.
    edit('c1', record => record.messages.splice(0))
    const result = await kind.push(context)

    expect(requests.flatMap(request => request.chats.flatMap(chat => chat.messages ?? []))).not.toContainEqual(expect.objectContaining({ deleted: true }))
    expect(result.rereadFromStart).toBe(true)

    // The read from the start gives the messages back.
    await kind.apply({ chats: [], messages: [remoteMessage('m1', 'One', 1000), remoteMessage('m2', 'Two', 1100)] }, context)
    expect(sessions.get('c1')!.messages.map(message => message.id)).toEqual(['m1', 'm2'])
  })

  it('keeps a message with a refused image on the device, and sends the other messages and chats', async () => {
    const image: ChatHistoryItem = { id: 'img', role: 'user', content: [{ type: 'image_url', image_url: { url: `airi-asset:${'a'.repeat(64)}` } }], createdAt: 1100 }
    const { kind, requests } = setup([
      { meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000), image] },
      { meta: metaOf('c2'), messages: [userMessage('m2', 'Two', 1000)] },
    ])
    vi.mocked(uploadCloudAttachment).mockRejectedValueOnce(new HttpResponseError(413, 'HTTP 413: Too large'))

    const result = await kind.push(context)

    const sent = requests.flatMap(request => request.chats.flatMap(chat => (chat.messages ?? []).map(message => message.id)))
    expect(sent.sort()).toEqual(['m1', 'm2'])
    expect(result.refused).toEqual([{ id: 'c1', reason: 'too-large' }])
  })

  it('keeps the mark of a session that changed during its push', async () => {
    const { kind, sessions, requests, fetchMock, edit } = setup([{ meta: metaOf('c1', { syncDirty: 1 }), messages: [userMessage('m1', 'One', 1000)] }])
    const send = fetchMock.getMockImplementation()!
    fetchMock.mockImplementationOnce(async (input, init) => {
      edit('c1', record => record.messages.push(userMessage('m2', 'Two', 1100)))
      return send(input, init)
    })

    const result = await kind.push(context)

    // The message arrived after the request was built. Its mark stays, and the next push sends only that message.
    expect(sessions.get('c1')!.meta.syncDirty).toBe(2)
    expect(result.pending).toBe(1)

    await kind.push(context)
    expect(requests.at(-1)!.chats[0].messages).toMatchObject([{ id: 'm2' }])
    expect(sessions.get('c1')!.meta.syncDirty).toBeUndefined()
  })

  it('sends the deletion of a chat and forgets it', async () => {
    const { kind, requests, deletedChats, chatStates } = setup()
    deletedChats.push('gone')
    chatStates.set('gone', { messages: { m1: 'h' } })

    await kind.push(context)

    expect(requests[0].chats).toEqual([{ id: 'gone', deleted: true, messages: [] }])
    expect(deletedChats).toEqual([])
    expect(chatStates.has('gone')).toBe(false)
  })

  it('finds the refused chat of a request, keeps it on the device, and sends the others', async () => {
    const { kind, sessions, refuse, fetchMock } = setup([
      { meta: metaOf('big'), messages: [userMessage('b1', 'Big', 1000)] },
      { meta: metaOf('ok'), messages: [userMessage('o1', 'Fine', 1000)] },
    ])
    refuse.set('big', 413)

    const result = await kind.push(context)

    expect(result.refused).toEqual([{ id: 'big', reason: 'too-large' }])
    expect(sessions.get('ok')!.meta.cloudChatId).toBe('ok')
    expect(sessions.get('big')!.meta.cloudChatId).toBeUndefined()

    // The same content is not sent again. A new local change tries again.
    fetchMock.mockClear()
    expect((await kind.push(context)).refused).toEqual([{ id: 'big', reason: 'too-large' }])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a session with a message that is larger than one request, and sends the rest of it', async () => {
    const { kind, sessions, requests } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'x'.repeat(700_000), 1000), userMessage('m2', 'Fits', 1100)] }])

    const result = await kind.push(context)

    expect(result.refused).toEqual([{ id: 'c1', reason: 'too-large' }])
    expect(requests[0].chats[0].messages).toMatchObject([{ id: 'm2' }])
    expect(sessions.get('c1')!.meta.cloudChatId).toBe('c1')
    // The status keeps the report while the message is on the device and not in the account.
    expect((await kind.push(context)).refused).toEqual([{ id: 'c1', reason: 'too-large' }])
  })

  it('throws for a failure that can pass, so the run tries again', async () => {
    const { kind, refuse, sessions } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000)] }])
    refuse.set('c1', 503)

    await expect(kind.push(context)).rejects.toMatchObject({ status: 503 })
    expect(sessions.get('c1')!.meta.cloudChatId).toBeUndefined()
  })

  it('sends nothing while the user keeps chats on this device, and counts what waits', async () => {
    const { kind, fetchMock, setEnabled } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000)] }, { meta: metaOf('task', { hidden: true }), messages: [] }])
    setEnabled(false)

    expect(await kind.push(context)).toEqual({ pending: 1, refused: [] })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('chat sync apply', () => {
  it('creates the session of a chat from another device, with its messages in the order of their times', async () => {
    const { kind, sessions } = setup()

    await kind.apply({
      chats: [remoteChat('c1', { title: 'Kyoto', archivedAt: new Date(1800).toISOString(), metadata: { import: { source: 'claude', batchId: 'b2' } } })],
      // The reply arrived first. Its question has the earlier time.
      messages: [remoteMessage('m2', 'Reply', 1100, { role: 'assistant', seq: 1 }), remoteMessage('m1', 'Question', 1000, { seq: 2 })],
    }, context)

    const record = sessions.get('c1')!
    expect(record.meta).toMatchObject({ sessionId: 'c1', characterId: 'luna', title: 'Kyoto', archivedAt: 1800, imported: { source: 'claude', batchId: 'b2' }, cloudChatId: 'c1', createdAt: 1000 })
    expect(record.meta.syncDirty).toBeUndefined()
    expect(record.messages.map(message => message.id)).toEqual(['m1', 'm2'])
  })

  it('changes nothing for the items that this device sent itself', async () => {
    const { kind, sessions, requests } = setup([{ meta: metaOf('c1', { title: 'Kyoto' }), messages: [userMessage('m1', 'One', 1000)] }])
    await kind.push(context)
    const before = structuredClone(sessions.get('c1'))

    await kind.apply({ chats: [remoteChat('c1', { title: 'Kyoto' })], messages: [remoteMessage('m1', 'One', 1000)] }, context)

    expect(sessions.get('c1')).toEqual(before)
    await kind.push(context)
    expect(requests).toHaveLength(1)
  })

  it('takes an edit and a deletion of another device for messages that did not change here', async () => {
    const { kind, sessions } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000), userMessage('m2', 'Two', 1100)] }])
    await kind.push(context)

    await kind.apply({ chats: [], messages: [remoteMessage('m1', 'One, edited there', 1000), remoteMessage('m2', '', 1100, { deletedAt: 3000 })] }, context)

    expect(sessions.get('c1')!.messages).toMatchObject([{ id: 'm1', content: 'One, edited there' }])
    expect(sessions.get('c1')!.meta.syncDirty).toBeUndefined()
  })

  it('keeps a local change that the account does not have, and marks the session for the next push', async () => {
    const { kind, sessions, requests, edit } = setup([{ meta: metaOf('c1', { title: 'Mine' }), messages: [userMessage('m1', 'One', 1000)] }])
    await kind.push(context)
    edit('c1', (record) => {
      record.messages[0] = userMessage('m1', 'One, edited here', 1000)
      record.meta.title = 'Mine, renamed here'
    })

    await kind.apply({ chats: [remoteChat('c1', { title: 'Renamed there' })], messages: [remoteMessage('m1', 'One, edited there', 1000)] }, context)

    expect(sessions.get('c1')!.meta.title).toBe('Mine, renamed here')
    expect(sessions.get('c1')!.messages).toMatchObject([{ content: 'One, edited here' }])

    await kind.push(context)
    expect(requests.at(-1)!.chats[0]).toMatchObject({ title: 'Mine, renamed here', messages: [{ id: 'm1', content: 'One, edited here' }] })
  })

  it('keeps the richer local message at the first read of a chat from before the account sync, and sends it', async () => {
    const reply: ChatHistoryItem = { id: 'a1', role: 'assistant', content: 'Sunny', slices: [{ type: 'text', text: 'Sunny' }], tool_results: [], categorization: { speech: 'Sunny', reasoning: 'Asked for weather' }, createdAt: 1000 }
    const { kind, sessions, requests } = setup([{ meta: metaOf('c1', { cloudChatId: 'c1' }), messages: [reply] }])

    // The account holds the plain text that the earlier sync sent.
    await kind.apply({ chats: [remoteChat('c1')], messages: [remoteMessage('a1', 'Sunny', 1000, { role: 'assistant' })] }, context)

    expect(sessions.get('c1')!.messages[0]).toMatchObject({ categorization: { reasoning: 'Asked for weather' } })
    await kind.push(context)
    expect(requests[0].chats[0].messages).toMatchObject([{ id: 'a1', extra: { reasoning: 'Asked for weather' } }])
  })

  it('keeps a rename that the user made between the plan and the write of an account change', async () => {
    const { kind, sessions, requests, hooks, edit } = setup([{ meta: metaOf('c1', { title: 'Before' }), messages: [] }])
    await kind.push(context)
    // The rename lands after the sync read the session, for example while an image downloads.
    hooks.afterRead = () => {
      hooks.afterRead = undefined
      edit('c1', record => record.meta.title = 'Renamed here')
    }

    await kind.apply({ chats: [remoteChat('c1', { title: 'Renamed there' })], messages: [] }, context)

    expect(sessions.get('c1')!.meta.title).toBe('Renamed here')
    await kind.push(context)
    expect(requests.at(-1)!.chats[0]).toMatchObject({ title: 'Renamed here' })
  })

  it('does not bring back a chat that the user deleted while its account change was read', async () => {
    const { kind, sessions, deletedChats, hooks } = setup([{ meta: metaOf('c1', { cloudChatId: 'c1' }), messages: [userMessage('m1', 'One', 1000)] }])
    hooks.afterRead = () => {
      hooks.afterRead = undefined
      sessions.delete('c1')
      deletedChats.push('c1')
    }

    await kind.apply({ chats: [remoteChat('c1', { title: 'Renamed there' })], messages: [remoteMessage('m2', 'Two', 1100)] }, context)

    expect(sessions.has('c1')).toBe(false)
  })

  it('removes the session of a chat that another device deleted, and leaves no deletion to send', async () => {
    const { kind, sessions, removed, requests } = setup([{ meta: metaOf('c1', { cloudChatId: 'c1' }), messages: [userMessage('m1', 'One', 1000)] }])

    await kind.apply({ chats: [remoteChat('c1', { deletedAt: new Date(3000).toISOString() })], messages: [] }, context)

    expect(removed).toEqual(['c1'])
    expect(sessions.has('c1')).toBe(false)
    await kind.push(context)
    expect(requests).toEqual([])
  })

  it('does not bring back a chat that the user deleted here before the deletion was sent', async () => {
    const { kind, sessions, deletedChats } = setup()
    deletedChats.push('c1')

    await kind.apply({ chats: [remoteChat('c1')], messages: [remoteMessage('m1', 'One', 1000)] }, context)

    expect(sessions.has('c1')).toBe(false)
  })

  it('leaves a session alone that stays on the device, and a chat without one character in the account', async () => {
    const { kind, sessions } = setup([{ meta: metaOf('task', { hidden: true }), messages: [] }])

    await kind.apply({
      chats: [remoteChat('task', { title: 'From the account' }), remoteChat('group', { members: [{ memberType: 'user', userId: 'owner', characterId: null }] })],
      messages: [],
    }, context)

    expect(sessions.get('task')!.meta.title).toBeUndefined()
    expect(sessions.has('group')).toBe(false)
  })

  it('skips creating a session if the account changed while the update waited in the persistence queue', async () => {
    const { kind, sessions, chatStates, hooks } = setup()
    let current = true
    hooks.beforeUpdate = () => {
      current = false
    }

    await kind.apply(
      { chats: [remoteChat('c1', { title: 'Old account chat' })], messages: [remoteMessage('m1', 'One', 1000)] },
      { userId: 'owner', isCurrent: () => current },
    )

    expect(sessions.has('c1')).toBe(false)
    expect(chatStates.has('c1')).toBe(false)
  })
})

describe('chat sync reset', () => {
  it('forgets what the account held and marks each session, so the device sends its chats again', async () => {
    const { kind, sessions, requests, chatStates } = setup([{ meta: metaOf('c1'), messages: [userMessage('m1', 'One', 1000)] }, { meta: metaOf('task', { hidden: true }), messages: [] }])
    await kind.push(context)

    await kind.reset(context)

    expect(chatStates.size).toBe(0)
    expect(sessions.get('c1')!.meta.syncDirty).toBe(1)
    expect(sessions.get('task')!.meta.syncDirty).toBeUndefined()
    await kind.push(context)
    expect(requests.at(-1)!.chats[0].messages).toMatchObject([{ id: 'm1' }])
  })

  it('stops uploading subsequent sessions when sync is disabled mid-push', async () => {
    const records = Array.from({ length: 55 }, (_, i) => ({ meta: metaOf(`c-${i}`), messages: [userMessage(`m-${i}`, `Msg ${i}`, 1000 + i)] }))
    const { kind, requests, hooks, setEnabled } = setup(records)
    let readCount = 0
    hooks.afterRead = () => {
      readCount += 1
      if (readCount >= 2)
        setEnabled(false)
    }

    const result = await kind.push(context)

    expect(requests.length).toBe(0)
    expect(result.pending).toBe(55)
  })
})
