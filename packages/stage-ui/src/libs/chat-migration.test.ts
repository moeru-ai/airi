import type { ImportedExport } from '@proj-airi/chat-importers'

import type { MigrationChoices } from './chat-migration'

import { describe, expect, it } from 'vitest'

import { historyItemsOf, isEmptyPlan, planMigration } from './chat-migration'

const claudeExport: ImportedExport = {
  source: 'claude',
  emptyChats: 0,
  memory: 'The user plans a trip.',
  groups: [
    { id: 'p1', kind: 'project', name: 'Novel', instructions: 'You edit a novel.', memory: 'The novel has two parts.' },
    { id: 'p2', kind: 'project', name: 'Taxes' },
  ],
  chats: [{ id: 'chat-1', messages: [{ role: 'user', text: 'Hello' }] }],
}

const chatGptExport: ImportedExport = {
  source: 'chatgpt',
  emptyChats: 0,
  groups: [{ id: 'g-1', kind: 'gpt' }, { id: 'g-2', kind: 'gpt' }],
  chats: [
    { id: 'chat-1', messages: [{ role: 'user', text: 'Plain chat' }] },
    { id: 'chat-2', groupId: 'g-1', messages: [{ role: 'user', text: 'First GPT' }] },
    { id: 'chat-3', groupId: 'g-2', messages: [{ role: 'user', text: 'Second GPT' }] },
  ],
}

function choicesOf(overrides: Partial<MigrationChoices>): MigrationChoices {
  return {
    target: { kind: 'new', name: 'ChatGPT' },
    characterGroupIds: [],
    persona: '',
    facts: [],
    includeExportMemory: true,
    labels: {
      unnamedGroup: (_group, index) => `GPT ${index}`,
      exportMemory: part => part ? `Memory, part ${part}` : 'Memory',
    },
    ...overrides,
  }
}

describe('planMigration', () => {
  it('puts every chat on a new target character by default', () => {
    const plan = planMigration(choicesOf({ export: chatGptExport, persona: ' You answer briefly. ' }))

    expect(plan.characters).toEqual([{ key: 'main', name: 'ChatGPT', description: 'You answer briefly.' }])
    expect(plan.existingTargetId).toBeUndefined()
    expect(plan.chats.map(item => item.character)).toEqual(['main', 'main', 'main'])
  })

  it('gives a selected group its own character with a numbered name, and its chats', () => {
    const plan = planMigration(choicesOf({ export: chatGptExport, characterGroupIds: ['g-2'], target: { kind: 'existing', characterId: 'airi' } }))

    expect(plan.characters).toEqual([{ key: 'group:g-2', name: 'GPT 1' }])
    expect(plan.existingTargetId).toBe('airi')
    expect(plan.chats.map(item => [item.chat.id, item.character])).toEqual([['chat-1', 'main'], ['chat-2', 'main'], ['chat-3', 'group:g-2']])
  })

  it('turns a Claude project into a character with its instructions and its memory', () => {
    const plan = planMigration(choicesOf({ export: claudeExport, characterGroupIds: ['p1'], target: { kind: 'new', name: 'Claude' } }))

    expect(plan.characters).toEqual([
      { key: 'main', name: 'Claude' },
      { key: 'group:p1', name: 'Novel', systemPrompt: 'You edit a novel.' },
    ])
    expect(plan.memories).toEqual([
      { description: 'Memory', body: 'The user plans a trip.' },
      { character: 'group:p1', description: 'Memory', body: 'The novel has two parts.' },
    ])
  })

  it('leaves the memory of the export out when the owner does not want it', () => {
    const plan = planMigration(choicesOf({ export: claudeExport, characterGroupIds: ['p1'], includeExportMemory: false, facts: [{ text: ' The user writes Rust. ' }, { text: '' }] }))

    expect(plan.memories).toEqual([{ description: 'The user writes Rust.', body: 'The user writes Rust.' }])
  })

  it('creates no character for facts alone', () => {
    const plan = planMigration(choicesOf({ facts: [{ text: 'The user writes Rust.' }] }))

    expect(plan.characters).toEqual([])
    expect(plan.existingTargetId).toBeUndefined()
    expect(isEmptyPlan(plan)).toBe(false)
    expect(isEmptyPlan(planMigration(choicesOf({})))).toBe(true)
  })

  it('splits a long memory text between paragraphs into entries of 2000 characters or fewer', () => {
    const paragraph = 'x'.repeat(900)
    const plan = planMigration(choicesOf({ export: { ...claudeExport, groups: [], memory: [paragraph, paragraph, paragraph].join('\n\n') } }))

    expect(plan.memories.map(entry => entry.description)).toEqual(['Memory, part 1', 'Memory, part 2'])
    expect(plan.memories.map(entry => entry.body.length)).toEqual([1802, 900])
  })

  it('cuts the index line of a long fact to 150 characters and keeps the whole fact as the body', () => {
    const fact = 'y'.repeat(200)
    const [entry] = planMigration(choicesOf({ facts: [{ text: fact }] })).memories

    expect(entry.description).toHaveLength(150)
    expect(entry.body).toBe(fact)
  })
})

describe('planMigration with evidence', () => {
  it('keeps the fact as the index line and its evidence as the body', () => {
    const [entry] = planMigration(choicesOf({ facts: [{ text: 'The user is Lin.', evidence: 'The user said "call me Lin". Date: [2026-03-01].', date: '2026-03-01' }] })).memories

    expect(entry).toEqual({ description: 'The user is Lin.', body: 'The user said "call me Lin". Date: [2026-03-01].', date: '2026-03-01' })
  })
})

describe('planMigration with a long fact', () => {
  it('keeps the whole fact in the body when the index line cuts it', () => {
    const fact = 'z'.repeat(200)
    const [entry] = planMigration(choicesOf({ facts: [{ text: fact, evidence: 'The user said it. Date: [2026-03-01].' }] })).memories

    expect(entry.description).toHaveLength(150)
    expect(entry.body).toBe(`${fact}\nThe user said it. Date: [2026-03-01].`)
  })

  it('keeps a fact and its evidence whole when they are longer than a body that a model writes', () => {
    const fact = 'z'.repeat(2500)
    const [entry] = planMigration(choicesOf({ facts: [{ text: fact, evidence: 'The user said it.' }] })).memories

    expect(entry.body).toBe(`${fact}\nThe user said it.`)
  })
})

describe('historyItemsOf', () => {
  it('keeps the time of each message and the thinking text of a reply', () => {
    const items = historyItemsOf({
      id: 'chat-1',
      messages: [
        { role: 'user', text: 'Why?', createdAt: 1000 },
        { role: 'assistant', text: 'Because.', reasoning: 'Think first.', createdAt: 2000 },
        { role: 'assistant', text: 'A reply without a time.' },
      ],
    })

    expect(items).toEqual([
      { role: 'user', content: 'Why?', createdAt: 1000 },
      { role: 'assistant', content: 'Because.', slices: [{ type: 'text', text: 'Because.' }], tool_results: [], categorization: { speech: 'Because.', reasoning: 'Think first.' }, createdAt: 2000 },
      { role: 'assistant', content: 'A reply without a time.', slices: [{ type: 'text', text: 'A reply without a time.' }], tool_results: [] },
    ])
  })
})
