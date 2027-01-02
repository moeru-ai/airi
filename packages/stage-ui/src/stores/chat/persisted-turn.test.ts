import type { ChatSessionRecord } from '../../types/chat-session'

import { describe, expect, it } from 'vitest'

import { persistedTurnOf } from './persisted-turn'

const record = {
  messages: [
    { role: 'user', id: 'user-1', content: 'I prefer tea.', createdAt: 100 },
    { role: 'assistant', id: 'reply-1', content: 'Got it.', createdAt: 101, completedAt: 102, slices: [], tool_results: [] },
  ] satisfies [ChatSessionRecord['messages'][number], ChatSessionRecord['messages'][number]],
}

describe('persisted turn projection', () => {
  it('keeps the exact source and assistant receipt without assistant text', () => {
    expect(persistedTurnOf(record, 'user-1', 'reply-1')).toEqual({
      userMessage: { id: 'user-1', at: 100, text: 'I prefer tea.' },
      assistantMessage: { id: 'reply-1', at: 102 },
    })
  })

  it('rejects a card-authored message and a reply from a different turn', () => {
    const [user, assistant] = record.messages
    const card = { ...user, role: 'user' as const, sentByCard: { source: 'card', recipeId: 'recipe' } }
    expect(persistedTurnOf({ messages: [card, assistant] }, 'user-1', 'reply-1')).toBeUndefined()
    expect(persistedTurnOf({ messages: [user, { ...card, id: 'other' }, assistant] }, 'user-1', 'reply-1')).toBeUndefined()
    expect(persistedTurnOf({ messages: [assistant, user] }, 'user-1', 'reply-1')).toBeUndefined()
  })

  it('rejects absent storage receipts, missing sources, interruptions and partial audio input', () => {
    const [user, assistant] = record.messages
    expect(persistedTurnOf(undefined, 'user-1', 'reply-1')).toBeUndefined()
    expect(persistedTurnOf(record, 'missing', 'reply-1')).toBeUndefined()
    expect(persistedTurnOf({ messages: [user, { ...assistant, role: 'assistant', interrupted: true }] }, 'user-1', 'reply-1')).toBeUndefined()
    expect(persistedTurnOf({ messages: [{ ...user, role: 'user', content: [] }, assistant] }, 'user-1', 'reply-1')).toBeUndefined()
  })
})
