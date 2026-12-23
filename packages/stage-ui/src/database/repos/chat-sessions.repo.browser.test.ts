import { expect, it } from 'vitest'

import { delivered, liveReply } from '../../stores/fixtures/computer-use'
import { chatSessionsRepo } from './chat-sessions.repo'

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
