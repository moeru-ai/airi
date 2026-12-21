import type { ChatHistoryItem } from '../../types/chat'
import type { MemoryEntry, MemoryWrite } from '../../types/memory'

import { describe, expect, it } from 'vitest'

import { canWriteMemory } from '.'

const drawing: MemoryEntry = { id: 'drawing', persona: 'studio', description: '图纸交期 Drawing deadline', body: '图纸周六交', updatedAt: 1 }
const budget: MemoryEntry = { id: 'budget', persona: 'studio', description: '预算交期 Budget deadline', body: '预算周六交', updatedAt: 1 }
const entries = [drawing, budget]
const move: MemoryWrite = { id: drawing.id, description: '图纸交期', body: '图纸下周一交' }

function answer(content: string): ChatHistoryItem {
  return { id: 'turn', role: 'user', content, createdAt: 4 }
}

const edit: ChatHistoryItem = { id: 'edit', role: 'user', content: '改到下周一', createdAt: 2 }
const question: ChatHistoryItem = {
  role: 'assistant',
  id: 'question',
  content: '请选择',
  slices: [{
    type: 'choices',
    questions: [{ header: '对象', question: '要改哪一项？', options: [{ label: '图纸' }, { label: '预算' }, { label: '两项都改' }] }],
  }],
  tool_results: [],
  createdAt: 3,
}

describe('writing a correction from the current chat turn', () => {
  it.each(['图纸改到下周一', 'Move the drawing deadline to Monday.', '把图纸改成 2026-04-20'])('accepts only the named target of %s', (text) => {
    const messages = [answer(text)]
    expect(canWriteMemory(move, entries, messages, 'studio', 'turn')).toBe(true)
    expect(canWriteMemory({ ...move, id: budget.id }, entries, messages, 'studio', 'turn')).toBe(false)
    expect(canWriteMemory({ ...move, id: undefined }, entries, messages, 'studio', 'turn')).toBe(false)
  })

  it.each(['改到下周一', 'Change it to Monday', '如果图纸改到下周一呢？', 'What if we move the drawing to Friday?', '算了，不改了', 'Cancel that change'])('refuses to guess for %s', (text) => {
    expect(canWriteMemory(move, entries, [answer(text)], 'studio', 'turn')).toBe(false)
  })

  it('uses one recent topic for an otherwise ambiguous request', () => {
    const reply: ChatHistoryItem = { ...question, content: '图纸仍是周六交。', slices: [] }
    const messages = [reply, answer('改到下周一')]
    expect(canWriteMemory(move, entries, messages, 'studio', 'turn')).toBe(true)
    expect(canWriteMemory({ ...move, id: budget.id }, entries, messages, 'studio', 'turn')).toBe(false)
  })

  it('accepts a named answer to the latest question in text or as a choice', () => {
    const messages = [edit, question, answer('只改图纸')]
    expect(canWriteMemory(move, entries, messages, 'studio', 'turn')).toBe(true)
    expect(canWriteMemory({ ...move, id: budget.id }, entries, messages, 'studio', 'turn')).toBe(false)
    const plain: ChatHistoryItem = { ...question, content: '要改图纸还是预算？', slices: [] }
    expect(canWriteMemory(move, entries, [edit, plain, answer('图纸')], 'studio', 'turn')).toBe(true)
  })

  it('allows both options only for the entries the question named', () => {
    const other = { ...budget, id: 'other', description: '午餐', body: '十二点' }
    const messages = [edit, question, answer('两项都改')]
    expect(canWriteMemory(move, [...entries, other], messages, 'studio', 'turn')).toBe(true)
    expect(canWriteMemory({ ...move, id: other.id }, [...entries, other], messages, 'studio', 'turn')).toBe(false)
    expect(canWriteMemory(move, entries, [answer('图纸和预算都改到下周一')], 'studio', 'turn')).toBe(true)
  })

  it.each(['是', '跳过', '算了', 'Not sure', 'yes'])('does not treat %s as a selection', (text) => {
    expect(canWriteMemory(move, entries, [edit, question, answer(text)], 'studio', 'turn')).toBe(false)
  })

  it('rejects a changed version, an earlier question or a stale turn', () => {
    const messages = [edit, question, answer('图纸')]
    expect(canWriteMemory(move, [{ ...drawing, updatedAt: 3 }, budget], messages, 'studio', 'turn')).toBe(false)
    expect(canWriteMemory(move, entries, [edit, question, { ...answer('图纸'), replyToMessageId: 'other' }], 'studio', 'turn')).toBe(false)
    expect(canWriteMemory(move, entries, messages, 'studio', 'edit')).toBe(false)
    expect(canWriteMemory(move, entries, [answer('只改图纸')], 'studio', 'turn')).toBe(false)
    expect(canWriteMemory({ ...move, id: undefined }, entries, [answer('只改图纸')], 'studio', 'turn')).toBe(false)
    expect(canWriteMemory(move, entries, [edit, { ...question, interrupted: true }, answer('只改图纸')], 'studio', 'turn')).toBe(false)
    expect(canWriteMemory(move, entries, [{ ...answer('图纸改到下周一'), sentByCard: { recipeId: 'card', source: 'report' } }], 'studio', 'turn')).toBe(false)
  })

  it('refuses updates to inactive, general, or other cards’ entries', () => {
    for (const changed of [{ ...drawing, disabled: true }, { ...drawing, persona: undefined }, { ...drawing, persona: 'other' }])
      expect(canWriteMemory(move, [changed], [answer('图纸改到下周一')], 'studio', 'turn')).toBe(false)
  })

  it('leaves ordinary writes and unrelated questions alone', () => {
    const save = { description: 'Iced tea', body: 'The owner prefers iced tea.' }
    expect(canWriteMemory(save, entries, [answer('Remember I prefer iced tea.')], 'studio', 'turn')).toBe(true)
    expect(canWriteMemory(save, entries, [answer('I like a change of scenery.')], 'studio', 'turn')).toBe(true)
    expect(canWriteMemory(save, entries, [edit, question, answer('Remember I prefer iced tea.')], 'studio', 'turn')).toBe(true)
  })
})
