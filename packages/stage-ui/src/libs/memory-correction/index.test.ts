import type { ChatHistoryItem } from '../../types/chat'
import type { MemoryEntry, MemoryWrite } from '../../types/memory'

import { describe, expect, it } from 'vitest'

import { canReadMemoryHistory, resolveMemoryPause, resolveMemoryWriteBatch } from '.'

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
  it.each([
    '不要把图纸改到下周一',
    '请别把图纸改到下周一',
    '图纸不用改到下周一',
    '不要记下我的预算',
    '别记这件事',
    '不要更新图纸交期',
    '请不要把我的预算存入长期记忆',
    '请忘掉我的预算',
    '不要忘掉我的图纸',
    'Forget the drawing.',
    '查看记忆历史',
    'Show my memory history.',
    '不要动图纸',
    '预算请别延期',
    'Do not postpone the drawing to Monday.',
    '假如图纸改到下周一呢',
    '如果预算涨到六千',
    'Do not move the drawing to Monday.',
    'Please don’t reschedule the drawing to Monday.',
    'Suppose the budget goes up to 6000.',
    '图纸改到下周一吗？',
  ])('rejects both additions and updates for %s', (text) => {
    const messages = [answer(text)]
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: undefined }], [], messages, 'studio', 'turn')).toBeUndefined()
  })

  it.each(['图纸不是周六交，是周一交', '把图纸交期从周六调整到下周一'])('keeps the original subject of %s', (text) => {
    const messages = [answer(text)]
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: budget.id }], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: undefined }], entries, messages, 'studio', 'turn')).toBeUndefined()
  })

  it('does not infer a subject from the old or new date', () => {
    expect(resolveMemoryWriteBatch([move], entries, [answer('不是周六，是周一')], 'studio', 'turn')).toBeUndefined()
  })

  it.each(['请记住，图纸交期改到下周一', 'Remember, move the drawing deadline to Monday.'])('allows a first record only when %s has no candidate', (text) => {
    const add = { ...move, id: undefined }
    const messages = [answer(text)]
    expect(resolveMemoryWriteBatch([add], [], messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([add], [budget], messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([add], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([add], [drawing, { ...drawing, id: 'another' }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([add], [{ ...drawing, disabled: true }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: budget.id }], [budget], messages, 'studio', 'turn')).toBeUndefined()
  })

  it.each(['图纸改到下周一', '图纸延期至周一', 'Postpone the drawing deadline until Monday.', 'Move the drawing deadline to Monday.', '把图纸改成 2026-04-20'])('accepts only the named target of %s', (text) => {
    const messages = [answer(text)]
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: budget.id }], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: undefined }], entries, messages, 'studio', 'turn')).toBeUndefined()
  })

  it.each(['改到下周一', 'Change it to Monday', '如果图纸改到下周一呢？', 'What if we move the drawing to Friday?', '算了，不改了', 'Cancel that change'])('refuses to guess for %s', (text) => {
    expect(resolveMemoryWriteBatch([move], entries, [answer(text)], 'studio', 'turn')).toBeUndefined()
  })

  it('uses one recent topic for an otherwise ambiguous request', () => {
    const reply: ChatHistoryItem = { ...question, content: '图纸仍是周六交。', slices: [] }
    const messages = [reply, answer('改到下周一')]
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: budget.id }], entries, messages, 'studio', 'turn')).toBeUndefined()
  })

  it('accepts a named answer to the latest question in text or as a choice', () => {
    const messages = [edit, question, answer('只改图纸')]
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: budget.id }], entries, messages, 'studio', 'turn')).toBeUndefined()
    const plain: ChatHistoryItem = { ...question, content: '要改图纸还是预算？', slices: [] }
    expect(resolveMemoryWriteBatch([move], entries, [edit, plain, answer('图纸')], 'studio', 'turn')).toBeDefined()
  })

  it('binds evidence to the validated owner turn when an imported history repeats a message id', () => {
    const current = answer('图纸改到周一')
    const messages = [answer('预算改到周五'), current]
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')?.source).toBe(current)
  })

  it('links the original request only to a reply to its own question', () => {
    const selection = answer('只改图纸')
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, selection], 'studio', 'turn')?.request).toEqual(edit)
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, selection], 'studio', 'edit')?.request).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, { ...selection, replyToMessageId: 'other' }], 'studio', 'turn')?.request).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, { ...question, interrupted: true }, selection], 'studio', 'turn')?.request).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, answer('记住我喜欢冰茶')], 'studio', 'turn')?.request).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, answer('算了')], 'studio', 'turn')?.request).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, answer('我喜欢冰茶')], 'studio', 'turn')?.request).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, answer('图纸改到下周二')], 'studio', 'turn')?.request).toBeUndefined()
  })

  it('requires both targets from the original question in the same batch', () => {
    const friday = { ...drawing, description: 'Friday meeting', body: 'Friday' }
    const saturday = { ...budget, description: 'Saturday meeting', body: 'Saturday' }
    const inputs = [friday, saturday].map(({ id }) => ({ id, description: 'Monday meeting', body: 'Monday' }))
    const messages = [{ ...edit, content: 'Move it to Monday' }, { ...question, content: 'Friday meeting or Saturday meeting?', slices: [] }, answer('Both')]
    const snapshot = [friday, saturday]
    expect(resolveMemoryWriteBatch(inputs, snapshot, messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch(inputs.slice(0, 1), snapshot, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([inputs[0]!, inputs[0]!], snapshot, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch(inputs, [friday, { ...saturday, updatedAt: 3 }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch(inputs, [friday, { ...saturday, persona: 'other' }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch(inputs, [friday, { ...saturday, disabled: true }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], [drawing], [answer('图纸和预算都改到周一')], 'studio', 'turn')).toBeUndefined()
  })

  it('allows both options only for the entries the question named', () => {
    const other = { ...budget, id: 'other', description: '午餐', body: '十二点' }
    const messages = [edit, question, answer('两项都改')]
    const both = [move, { ...move, id: budget.id }]
    expect(resolveMemoryWriteBatch(both, [...entries, other], messages, 'studio', 'turn')?.request).toBe(edit)
    expect(resolveMemoryWriteBatch([move], [...entries, other], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move, { ...move, id: other.id }], [...entries, other], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch(both, entries, [answer('图纸和预算都改到下周一')], 'studio', 'turn')).toBeDefined()
  })

  it.each(['是', '跳过', '算了', '不是图纸', '图纸不要动', 'Not sure', 'yes'])('does not treat %s as a selection', (text) => {
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, answer(text)], 'studio', 'turn')).toBeUndefined()
  })

  it('rejects a changed version, an earlier question or a stale turn', () => {
    const messages = [edit, question, answer('图纸')]
    expect(resolveMemoryWriteBatch([move], [{ ...drawing, updatedAt: 3 }, budget], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, { ...answer('图纸'), replyToMessageId: 'other' }], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'edit')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [answer('只改图纸')], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: undefined }], entries, [answer('只改图纸')], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, { ...question, interrupted: true }, answer('只改图纸')], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [{ ...answer('图纸改到下周一'), sentByCard: { recipeId: 'card', source: 'report' } }], 'studio', 'turn')).toBeUndefined()
  })

  it('rejects a reply to a cancelled correction before checking ordinary writes', () => {
    const cancelled = { ...answer('算了'), id: 'cancel' }
    const closed: ChatHistoryItem = { ...question, id: 'closed', content: '好的', slices: [], createdAt: 5 }
    const late = { ...answer('图纸'), createdAt: 6, replyToMessageId: question.id }
    const messages = [edit, question, cancelled, closed, late]
    expect(resolveMemoryWriteBatch([{ ...move, id: budget.id }], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: undefined }], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, messages, 'studio', 'turn')?.request).toBeUndefined()
    const plain: ChatHistoryItem = { ...question, content: '图纸还是预算？', slices: [] }
    expect(resolveMemoryWriteBatch([move], entries, [edit, plain, cancelled, closed, late], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [cancelled, closed, late], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([move], entries, [edit, question, late], 'studio', 'turn')).toBeDefined()
  })

  it('allows a fresh instruction that quotes an earlier ordinary message', () => {
    const topic = { ...answer('今天喝冰茶'), id: 'topic' }
    const reply: ChatHistoryItem = { ...question, content: '好的', slices: [] }
    const messages = [topic, reply, { ...answer('请记住我喜欢冰茶'), replyToMessageId: topic.id }]
    const drink = { description: '饮料', body: '喜欢冰茶' }
    expect(resolveMemoryWriteBatch([drink], entries, messages, 'studio', 'turn')).toBeDefined()
    const earlier = { ...question, id: 'drink', content: '你喜欢什么饮料？', slices: [] }
    const fresh = { ...answer('请记住我喜欢冰茶'), replyToMessageId: earlier.id }
    expect(resolveMemoryWriteBatch([drink], entries, [earlier, topic, reply, fresh], 'studio', 'turn')).toBeDefined()
  })

  it('prevents new chat entries from reviving a paused personal or general memory', () => {
    const paused = { ...drawing, disabled: true }
    const messages = [answer('请记住图纸交期是周一')]
    const sameName = { description: ' 图纸交期 DRAWING DEADLINE ', body: '图纸周一交' }
    const sameFact = { description: 'Schedule', body: drawing.body }
    const unrelated = { description: '午餐', body: '十二点' }
    expect(resolveMemoryWriteBatch([unrelated, sameName], [paused], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([sameName], [{ ...paused, persona: undefined }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([sameFact], [paused], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([sameName], [{ ...paused, persona: 'other' }], messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([sameName], [drawing], messages, 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([unrelated], [paused], messages, 'studio', 'turn')).toBeDefined()
  })

  it('refuses updates to inactive, general, or other cards’ entries', () => {
    for (const changed of [{ ...drawing, disabled: true }, { ...drawing, persona: undefined }, { ...drawing, persona: 'other' }])
      expect(resolveMemoryWriteBatch([move], [changed], [answer('图纸改到下周一')], 'studio', 'turn')).toBeUndefined()
  })

  it('leaves ordinary writes and unrelated questions alone', () => {
    const save = { description: 'Iced tea', body: 'The owner prefers iced tea.' }
    expect(resolveMemoryWriteBatch([save], entries, [answer('Remember I prefer iced tea.')], 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([save], entries, [answer('I like a change of scenery.')], 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([save], entries, [edit, question, answer('Remember I prefer iced tea.')], 'studio', 'turn')).toBeDefined()
    expect(resolveMemoryWriteBatch([save], entries, [answer('Can you remember that I prefer iced tea?')], 'studio', 'turn')).toBeDefined()
    const tea = { ...drawing, ...save }
    expect(resolveMemoryWriteBatch([move], [tea], [answer('交期改到下周一')], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryWriteBatch([{ ...move, id: undefined }], [tea], [answer('请记住，交期改到下周一')], 'studio', 'turn')).toBeDefined()
  })
})

describe('pausing a personal memory', () => {
  it.each(['请忘掉图纸', '忘记我的图纸', '请把图纸忘了', 'Please forget the drawing.', 'Forget about my drawing deadline.'])('matches only the named entry for %s', (text) => {
    const messages = [answer(text)]
    expect(resolveMemoryPause(entries, messages, 'studio', 'turn')).toBe(drawing)
    expect(resolveMemoryPause([...entries, { ...drawing, id: 'other' }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryPause([{ ...drawing, updatedAt: 5 }], messages, 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryPause([{ ...drawing, persona: undefined }], messages, 'studio', 'turn')).toBeUndefined()
  })

  it.each(['不要忘掉图纸', '如果忘掉图纸', '忘记图纸了吗？', '忘掉交期', '忘掉图纸和预算', '图纸周六交', 'Do not forget the drawing.', 'I forgot the drawing.', 'Forget the draw.'])('refuses an unclear pause for %s', (text) => {
    expect(resolveMemoryPause(entries, [answer(text)], 'studio', 'turn')).toBeUndefined()
  })

  it('rejects stale turns, card messages and notifications', () => {
    const request = answer('Forget the drawing')
    expect(resolveMemoryPause(entries, [request, { ...answer('Stop'), id: 'later' }], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryPause(entries, [{ ...request, sentByCard: { recipeId: 'card', source: 'report' } }], 'studio', 'turn')).toBeUndefined()
    expect(resolveMemoryPause(entries, [{ ...request, notice: { source: 'timer' } }], 'studio', 'turn')).toBeUndefined()
  })
})

describe('reading memory history', () => {
  it.each(['上次世界杯是在哪举办的？', '之前世界杯是在哪里举办的？', 'What changed in the latest software update?', 'What changed in the previous software update?', 'What was the original release date of Linux?', 'Who won last time?'])('keeps unrelated questions private for %s', (text) => {
    expect(canReadMemoryHistory([answer(text)], 'turn', entries)).toBe(false)
  })

  it.each(['上次我说的交期是什么？', 'What did I tell you last time?', 'What changed in my memory history?'])('recognizes owner recall in %s', (text) => {
    expect(canReadMemoryHistory([answer(text)], 'turn', entries)).toBe(true)
  })

  it.each(['我原来怎么说的？', '图纸之前的交期是什么？', '查看记忆历史', '请给我看当时的原话', 'What did I say before?', 'Show my memory history.', 'What was the deadline before?'])('allows a direct request for %s', (text) => {
    expect(canReadMemoryHistory([answer(text)], 'turn', entries)).toBe(true)
  })

  it.each(['图纸交期是多少？', '我之前说的预算改到六千', '不要给我看历史记录', '如果我问之前的交期是什么呢？', '请告诉我历史上发生了什么？', 'Remember I used to like tea.', 'What is the deadline?', 'Do not show my memory history.', 'What do we need before lunch?', 'Show the history of paper.'])('keeps earlier versions private for %s', (text) => {
    expect(canReadMemoryHistory([answer(text)], 'turn')).toBe(false)
  })

  it('rejects stale turns, reports and notifications', () => {
    const request = answer('What did I say before?')
    expect(canReadMemoryHistory([request, { ...answer('New request'), id: 'later' }], 'turn')).toBe(false)
    expect(canReadMemoryHistory([{ ...request, sentByCard: { recipeId: 'card', source: 'report' } }], 'turn')).toBe(false)
    expect(canReadMemoryHistory([{ ...request, notice: { source: 'timer' } }], 'turn')).toBe(false)
  })
})
