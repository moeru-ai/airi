import type { ChatSessionMeta } from '../../types/chat-session'
import type { MemoryErasureCommit } from '../../types/memory'

import { expect, it, vi } from 'vitest'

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
