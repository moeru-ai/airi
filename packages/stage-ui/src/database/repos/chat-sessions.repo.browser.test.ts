import type { ChatSessionMeta, ChatSessionRecord } from '../../types/chat-session'
import type { MemoryErasureCommit } from '../../types/memory'

import { assert, expect, it, vi } from 'vitest'

import { isCloudSyncableMessage } from '../../libs/chat-sync/wire-message'
import { maskMemoryMessages, planMemoryRedactions } from '../../libs/memory-redaction'
import { summarizeSessionMessages } from '../../stores/chat/session-summary'
import { classifySerializedProjection } from '../../stores/devtools/context-projection'
import { delivered, liveReply } from '../../stores/fixtures/computer-use'
import { storage } from '../storage'
import { chatSessionsRepo } from './chat-sessions.repo'
import { memoryRepo } from './memory.repo'

it('restores the desktop transcript from IndexedDB without its live delivery', async () => {
  const sessionId = crypto.randomUUID()
  const meta = { sessionId, userId: 'test-user', characterId: 'default', createdAt: 0, updatedAt: 0 }
  const reply = liveReply()
  expect(delivered(reply)).toBe(true)
  try {
    await chatSessionsRepo.saveSession(sessionId, {
      meta,
      messages: [reply],
    })
    const saved = await chatSessionsRepo.getSession(sessionId)
    const restored = saved?.messages[0]
    expect(restored).toMatchObject({ id: reply.id, tool_results: reply.tool_results, generationTranscript: reply.generationTranscript })
    if (restored?.role !== 'assistant')
      throw new Error('Expected the stored assistant reply.')
    expect(delivered(restored)).toBe(false)
  }
  finally {
    await chatSessionsRepo.deleteSession(sessionId, meta)
  }
})

it('requires a new review when a Spark reaction repeats a fact after the preview', async () => {
  const userId = crypto.randomUUID()
  const sessionId = crypto.randomUUID()
  const meta = { sessionId, userId, characterId: 'default', createdAt: 1, updatedAt: 1 }
  const scope = { sessionId, persona: meta.characterId, task: false }
  const fact = {
    id: 'budget',
    persona: meta.characterId,
    description: 'Budget',
    body: '5000 credits',
    updatedAt: 1,
    source: { sessionId, messageId: 'source', quote: '5000 credits' },
  }
  const source = { id: 'source', role: 'user' as const, content: 'Budget 5000 credits' }
  const content = 'Due Monday, budget 5000 credits.'
  const reaction = {
    id: 'notification',
    role: 'assistant' as const,
    proactive: { turnId: 'spark:reminder', source: 'spark:notify' },
    content,
    slices: [{ type: 'text' as const, text: content }],
    tool_results: [],
  }
  const messages = [source, reaction]
  const prepare = (record: ChatSessionRecord) => ({
    ...record.meta,
    summary: summarizeSessionMessages(record.messages),
  })
  try {
    await chatSessionsRepo.saveIndex({ userId, characters: { default: { activeSessionId: sessionId, sessions: { [sessionId]: meta } } } })
    await chatSessionsRepo.saveSession(sessionId, { meta, messages: [source] })
    const first = planMemoryRedactions(fact, [{ ...scope, messages: [source] }], false)
    await chatSessionsRepo.saveSession(sessionId, { meta, messages })
    const breakdown = classifySerializedProjection({ messages })
    expect(breakdown.sections[1].preview).toContain(fact.body)
    await chatSessionsRepo.saveContextComposition(sessionId, { roundId: 'reply', breakdown })
    expect(await chatSessionsRepo.redactMessages(userId, userId, first.apply([]), prepare, () => true)).toBeNull()
    expect(await chatSessionsRepo.getSessionMessages(sessionId)).toEqual(messages)
    expect(JSON.stringify(maskMemoryMessages(messages, scope, [fact]))).not.toContain(fact.body)

    const review = planMemoryRedactions(fact, [{ ...scope, messages }], false)
    expect(review.candidates).toHaveLength(1)
    expect(review.apply([])[0].after[1]).toEqual(reaction)
    const changes = review.apply([review.candidates[0].key])
    expect(await chatSessionsRepo.redactMessages(userId, userId, changes, prepare, () => true)).toHaveLength(1)
    const saved = await chatSessionsRepo.getSession(sessionId)
    expect(JSON.stringify(saved)).not.toContain(fact.body)
    const composition = await chatSessionsRepo.getContextComposition(sessionId)
    expect(composition?.breakdown.totalBytes).toBe(breakdown.totalBytes)
    expect(JSON.stringify(composition)).not.toContain(fact.body)
    expect(saved?.meta.summary?.lastText).toContain('Monday')
    const reply = saved?.messages[1]
    assert(reply)
    expect(reply).toMatchObject({
      id: reaction.id,
      proactive: reaction.proactive,
      content: 'Due Monday, budget […].',
      slices: [{ type: 'text', text: 'Due Monday, budget […].' }],
    })
    expect(isCloudSyncableMessage(reply)).toBe(false)
    expect(await chatSessionsRepo.getOutbox(userId)).toEqual([])
  }
  finally {
    await chatSessionsRepo.deleteSession(sessionId, meta)
    await storage.removeItem(`local:chat/index/${userId}`)
  }
})

it('commits all redactions, summaries and pending sends together and rejects stale previews', async () => {
  const owner = crypto.randomUUID()
  const first = crypto.randomUUID()
  const second = crypto.randomUUID()
  const meta = (sessionId: string): ChatSessionMeta => ({ sessionId, userId: owner, characterId: 'default', createdAt: 1, updatedAt: 1 })
  const before = [{ role: 'user' as const, id: 'source', content: 'Due Monday, cost 5000.' }]
  const after = [{ ...before[0], content: 'Due Monday.' }]
  const changes = [first, second].map(sessionId => ({ sessionId, before, after }))
  const fact = { id: crypto.randomUUID(), description: 'Budget', body: '5000', updatedAt: 1 }
  const key = `memory:${fact.id}`
  const commit: MemoryErasureCommit = { ids: [fact.id], versions: [[fact.id, fact.updatedAt]], pending: [] }
  const save = (current = () => true) => chatSessionsRepo.redactMessages(owner, owner, changes, record => ({
    ...record.meta,
    summary: { firstText: 'Due Monday.' },
  }), current, commit)
  try {
    await storage.setItemRaw(key, fact)
    await chatSessionsRepo.saveIndex({ userId: owner, characters: {
      default: { activeSessionId: first, sessions: { [first]: meta(first), [second]: meta(second) } },
    } })
    await chatSessionsRepo.saveSession(first, { meta: meta(first), messages: before })
    await chatSessionsRepo.saveSession(second, { meta: meta(second), messages: after })
    await chatSessionsRepo.enqueueOutbox(owner, {
      messageId: 'source',
      sessionId: first,
      role: 'user',
      content: before[0].content,
      attempts: 0,
      queuedAt: 1,
    })
    expect(await save()).toBeNull()
    expect(await chatSessionsRepo.getSessionMessages(first)).toEqual(before)
    await chatSessionsRepo.saveSession(second, { meta: meta(second), messages: before })
    const current = vi.fn(() => false).mockReturnValueOnce(true)
    expect(await save(current)).toBeNull()
    expect(await storage.getItemRaw(key)).toEqual(fact)
    expect(await chatSessionsRepo.getSessionMessages(second)).toEqual(before)
    expect(await chatSessionsRepo.getOutbox(owner)).toHaveLength(1)
    const write = vi.spyOn(chatSessionsRepo, 'saveIndex').mockRejectedValueOnce(new Error('quota'))
    try {
      await expect(save()).rejects.toThrow('quota')
    }
    finally {
      write.mockRestore()
    }
    expect(await chatSessionsRepo.getSessionMessages(first)).toEqual(before)
    const persist = memoryRepo.commitErasure.bind(memoryRepo)
    const failure = vi.spyOn(memoryRepo, 'commitErasure').mockImplementationOnce(async (input) => {
      await persist(input)
      throw new Error('memory write failed')
    })
    try {
      await expect(save()).rejects.toThrow('memory write failed')
    }
    finally {
      failure.mockRestore()
    }
    expect(await storage.getItemRaw(key)).toEqual(fact)
    expect(await chatSessionsRepo.getSessionMessages(first)).toEqual(before)
    expect(await chatSessionsRepo.getSessionMessages(second)).toEqual(before)
    expect(await chatSessionsRepo.getOutbox(owner)).toMatchObject([{ content: before[0].content }])
    expect((await chatSessionsRepo.getIndex(owner))?.characters.default.sessions[first].summary).toBeUndefined()
    expect(await save()).toHaveLength(2)
    expect(await storage.getItemRaw(key)).toMatchObject({ id: fact.id, deleted: true, erased: true })
    expect(await chatSessionsRepo.getSessionMessages(first)).toEqual(after)
    expect(await chatSessionsRepo.getSessionMessages(second)).toEqual(after)
    expect(await chatSessionsRepo.getOutbox(owner)).toMatchObject([{ messageId: 'source', content: after[0].content }])
    expect((await chatSessionsRepo.getIndex(owner))?.characters.default.sessions[first].summary?.firstText).toBe('Due Monday.')
    expect(await save()).toBeNull()
  }
  finally {
    await storage.removeItem(key)
    await chatSessionsRepo.deleteSession(first, meta(first))
    await chatSessionsRepo.deleteSession(second, meta(second))
    await storage.removeItem(`local:chat/index/${owner}`)
    await storage.removeItem(`local:chat/outbox/${owner}`)
  }
})
