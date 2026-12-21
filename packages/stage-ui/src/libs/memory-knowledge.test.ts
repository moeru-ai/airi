import type { KnowledgeInput } from './memory-knowledge'

import { describe, expect, it } from 'vitest'

import { encodeMemoryKnowledge, memoryKnowledgeOf, memorySearchText, sortedMemoryEntries } from './memory-knowledge'

const preference: KnowledgeInput = {
  kind: 'preference',
  topic: 'Conversation',
  tags: [' Tone ', 'ＴＯＮＥ', 'short replies'],
  importance: 'normal',
  content: 'Use a gentle tone.',
  evidence: 'The owner asked for this tone.',
}

describe('structured memory', () => {
  it('round-trips canonical tags and retains application origin', () => {
    const body = encodeMemoryKnowledge(preference, { sessionId: 'chat-1', turnId: 'turn-1' })
    expect(memoryKnowledgeOf({ body })).toEqual({
      ...preference,
      tags: ['short replies', 'tone'],
      format: 'airi-memory/v1',
      origin: { sessionId: 'chat-1', turnId: 'turn-1' },
    })
  })

  it('keeps ordinary text and malformed documents in the plain-text format', () => {
    for (const body of ['Remember tea.', '{ unfinished', '{"format":"airi-memory/v1","kind":"lesson"}', '{}'])
      expect(memoryKnowledgeOf({ body })).toBeUndefined()
  })

  it('rejects blank evidence, extra fields, and invalid application origins', () => {
    expect(() => encodeMemoryKnowledge({ ...preference, evidence: ' ' }, null)).toThrow('Invalid structured memory.')
    expect(() => encodeMemoryKnowledge({ ...preference, tags: ['x'.repeat(41)] }, null)).toThrow('Invalid structured memory.')
    expect(() => encodeMemoryKnowledge(preference, { sessionId: '', turnId: 'turn-1' })).toThrow('Invalid structured memory.')
    const body = encodeMemoryKnowledge(preference, null)
    expect(memoryKnowledgeOf({ body: body.replace('"kind":', '"verified":true,"kind":') })).toBeUndefined()
  })

  it('searches lesson content and applicability without matching turn identifiers', () => {
    const body = encodeMemoryKnowledge({
      kind: 'lesson',
      topic: 'Planning',
      tags: ['calendar'],
      importance: 'high',
      situation: 'Planning a meeting.',
      mistake: 'Assumed a time zone.',
      correction: 'Ask which time zone applies.',
      evidence: 'The owner corrected the meeting time.',
      appliesWhen: 'A schedule has no time zone.',
    }, { sessionId: 'private-correlation-value', turnId: 'turn-1' })
    const text = memorySearchText({ id: 'lesson-1', description: 'Time zones', body, updatedAt: 1 })
    expect(text).toContain('Ask which time zone applies.')
    expect(text).toContain('A schedule has no time zone.')
    expect(text).not.toContain('private-correlation-value')
  })

  it('sorts by category, topic, importance, recency, and id without mutating storage', () => {
    const make = (id: string, input: KnowledgeInput, updatedAt = 1) => ({ id, body: encodeMemoryKnowledge(input, null), description: id, updatedAt })
    const entries = [
      make('z', preference, 2),
      make('a', { ...preference, importance: 'high' }),
      make('b', { ...preference, importance: 'high' }),
      make('first-topic', { ...preference, topic: 'Animals' }),
      { id: 'plain', description: 'plain', body: 'text', updatedAt: 10 },
      make('fact', { ...preference, kind: 'fact' }),
    ]
    const snapshot = structuredClone(entries)
    expect(sortedMemoryEntries(entries).map(entry => entry.id)).toEqual(['fact', 'first-topic', 'a', 'b', 'z', 'plain'])
    expect(entries).toEqual(snapshot)
  })
})
