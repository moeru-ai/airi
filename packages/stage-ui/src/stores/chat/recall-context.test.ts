import type { ChatHistoryItem } from '@proj-airi/core-agent'

import { memoryRecallContextSchema } from '@proj-airi/stage-shared/memory-formation'
import { safeParse } from 'valibot'
import { describe, expect, it } from 'vitest'

import { assembleRecallContext } from './recall-context'

function owner(id: string, content: string, createdAt: number): ChatHistoryItem {
  return {
    role: 'user',
    id,
    content,
    createdAt,
  }
}

describe('native recall context', () => {
  it('preserves the current query and sends at most four earlier owner observations', () => {
    const context = assembleRecallContext([
      ...Array.from({ length: 28 }, (_, i) => owner(`prior-${i}`, `Earlier ${i}`, i)),
      { ...owner('notice', 'Automated task notice', 28), notice: { source: 'task' } },
      { role: 'system', content: 'System prompt' },
      { role: 'assistant', content: 'Unsupported assistant claim', slices: [], tool_results: [] },
      owner('long', 'x'.repeat(1025), 29),
      owner('query', 'What about that one?\nHere is a second line.', 30),
      owner('after', 'A later turn', 31),
    ], 'query', 'automatic')

    expect(context?.current).toEqual({ id: 'query', text: 'What about that one?\nHere is a second line.', observedAt: 30 })
    expect(context?.recent.map(item => item.id)).toEqual(['prior-24', 'prior-25', 'prior-26', 'prior-27'])
    expect(safeParse(memoryRecallContextSchema, context).success).toBe(true)
  })

  it('preserves deliberate intent and rejects changed protocol versions and modes', () => {
    const context = assembleRecallContext([owner('query', '¿Qué te dije antes?', 2)], 'query', 'deliberate')

    expect(context?.mode).toBe('deliberate')
    expect(safeParse(memoryRecallContextSchema, { ...context, version: 'm3/2' }).success).toBe(false)
    expect(safeParse(memoryRecallContextSchema, { ...context, mode: 'unknown' }).success).toBe(false)
  })

  it('keeps an explicitly referenced owner turn inside the same observation budget', () => {
    const context = assembleRecallContext([
      owner('target', 'My project is Cedar Atlas.', 1),
      ...Array.from({ length: 5 }, (_, index) => owner(`recent-${index}`, 'Recent chat', index + 2)),
      { ...owner('query', 'What about that project?', 7), replyToMessageId: 'target' },
    ], 'query', 'deliberate')

    expect(context?.recent.map(item => item.id)).toEqual(['target', 'recent-2', 'recent-3', 'recent-4'])
  })

  it('excludes messages sent by recipe cards from owner observations', () => {
    const card = { role: 'user' as const, id: 'card', content: 'generated', createdAt: 1, sentByCard: { source: 'card', recipeId: 'recipe' } }
    expect(assembleRecallContext([card], 'card', 'automatic')).toBeUndefined()
    expect(assembleRecallContext([card, owner('query', 'What?', 2)], 'query', 'automatic')?.recent).toEqual([])
  })

  it('withholds without an eligible source for the correlated attempt', () => {
    expect(assembleRecallContext([owner('older', 'Recent chat', 2)], 'query', 'automatic')).toBeUndefined()
    expect(assembleRecallContext([owner('query', 'x'.repeat(4097), 2)], 'query', 'automatic')).toBeUndefined()
  })
})
