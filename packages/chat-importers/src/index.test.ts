import type { ExportFiles } from './types'

import { describe, expect, it } from 'vitest'

import { parseProfileReply, profilePrompt, readExport, UnknownExportError } from './index'

function filesOf(contents: Record<string, unknown>): ExportFiles {
  return {
    paths: Object.keys(contents),
    readText: async path => typeof contents[path] === 'string' ? contents[path] : JSON.stringify(contents[path]),
  }
}

function node(id: string, parent: string | null, children: string[], message?: Record<string, unknown>) {
  return { id, parent, children, message: message ?? null }
}

function chatGptMessage(role: string, parts: unknown[], extra: Record<string, unknown> = {}) {
  return { author: { role }, create_time: 1700000000, content: { content_type: 'text', parts }, ...extra }
}

describe('readExport with a ChatGPT export', () => {
  const chat = {
    conversation_id: 'chat-1',
    title: 'Rust lifetimes',
    create_time: 1700000000,
    update_time: 1700000600,
    current_node: 'answer-2',
    gizmo_id: 'g-abc',
    mapping: {
      'root': node('root', null, ['instructions']),
      'instructions': node('instructions', 'root', ['question'], chatGptMessage('user', ['Answer briefly.'], { metadata: { is_user_system_message: true } })),
      // Two branches: the first reply, then a new one.
      'question': node('question', 'instructions', ['answer-1', 'thoughts'], chatGptMessage('user', ['What is a lifetime?'], { create_time: 1700000100 })),
      'answer-1': node('answer-1', 'question', [], chatGptMessage('assistant', ['The first reply.'])),
      'thoughts': node('thoughts', 'question', ['tool-call'], { author: { role: 'assistant' }, content: { content_type: 'thoughts', thoughts: [{ content: 'Compare the two borrows.' }] } }),
      'tool-call': node('tool-call', 'thoughts', ['tool-result'], { author: { role: 'assistant' }, recipient: 'python', content: { content_type: 'code', text: 'print(1)' } }),
      'tool-result': node('tool-result', 'tool-call', ['answer-2a'], chatGptMessage('tool', ['1'])),
      'answer-2a': node('answer-2a', 'tool-result', ['answer-2'], chatGptMessage('assistant', ['A lifetime names a scope.'], { recipient: 'all' })),
      'answer-2': node('answer-2', 'answer-2a', [], chatGptMessage('assistant', ['It does not change the scope.', { content_type: 'image_asset_pointer' }])),
    },
  }

  it('reads the current branch as text, with thoughts as reasoning', async () => {
    const result = await readExport(filesOf({ 'export/conversations.json': [chat] }))

    expect(result.source).toBe('chatgpt')
    expect(result.chats).toHaveLength(1)
    expect(result.chats[0]).toMatchObject({ id: 'chat-1', title: 'Rust lifetimes', createdAt: 1700000000000, updatedAt: 1700000600000, groupId: 'g-abc' })
    expect(result.chats[0].messages).toEqual([
      { role: 'user', text: 'What is a lifetime?', createdAt: 1700000100000 },
      { role: 'assistant', text: 'A lifetime names a scope.\n\nIt does not change the scope.', createdAt: 1700000000000, reasoning: 'Compare the two borrows.' },
    ])
  })

  it('keeps thoughts between two parts of a reply on that reply', async () => {
    const result = await readExport(filesOf({ 'conversations.json': [{
      conversation_id: 'chat-4',
      current_node: 'next-answer',
      mapping: {
        'question': node('question', null, ['part-1'], chatGptMessage('user', ['Is it prime?'])),
        'part-1': node('part-1', 'question', ['thoughts'], chatGptMessage('assistant', ['I will check.'])),
        'thoughts': node('thoughts', 'part-1', ['part-2'], { author: { role: 'assistant' }, content: { content_type: 'thoughts', thoughts: [{ content: 'Try small divisors.' }] } }),
        'part-2': node('part-2', 'thoughts', ['next-question'], chatGptMessage('assistant', ['Yes, 97 is prime.'])),
        'next-question': node('next-question', 'part-2', ['next-answer'], chatGptMessage('user', ['Thanks.'])),
        'next-answer': node('next-answer', 'next-question', [], chatGptMessage('assistant', ['Any time.'])),
      },
    }] }))

    expect(result.chats[0].messages.map(message => [message.text, message.reasoning])).toEqual([
      ['Is it prime?', undefined],
      ['I will check.\n\nYes, 97 is prime.', 'Try small divisors.'],
      ['Thanks.', undefined],
      ['Any time.', undefined],
    ])
  })

  it('lists each custom GPT and project one time', async () => {
    const result = await readExport(filesOf({ 'conversations.json': [chat, { ...chat, conversation_id: 'chat-2' }, { ...chat, conversation_id: 'chat-3', gizmo_id: 'g-p-123' }] }))

    expect(result.groups).toEqual([{ id: 'g-abc', kind: 'gpt' }, { id: 'g-p-123', kind: 'project' }])
  })

  it('takes the newest branch when the export names no current node', async () => {
    const result = await readExport(filesOf({ 'conversations.json': [{ ...chat, current_node: undefined }] }))

    expect(result.chats[0].messages.at(-1)?.text).toBe('A lifetime names a scope.\n\nIt does not change the scope.')
  })

  it('reads the chat files of a split export, and counts chats without text', async () => {
    const empty = { conversation_id: 'chat-empty', mapping: { root: node('root', null, []) } }
    const result = await readExport(filesOf({ 'conversations-001.json': [empty], 'conversations-000.json': [chat] }))

    expect(result.chats.map(item => item.id)).toEqual(['chat-1'])
    expect(result.emptyChats).toBe(1)
  })
})

describe('readExport with a Claude export', () => {
  const files = {
    'conversations.json': [
      {
        uuid: 'chat-1',
        name: 'Trip plan',
        created_at: '2026-01-02T03:04:05.000Z',
        updated_at: '2026-01-02T04:00:00.000Z',
        chat_messages: [
          { sender: 'human', text: 'Plan three days in Kyoto.', created_at: '2026-01-02T03:04:05.000Z', content: [{ type: 'text', text: 'Plan three days in Kyoto.' }] },
          { sender: 'assistant', text: 'Day one: Fushimi Inari.', created_at: '2026-01-02T03:04:30.000Z', content: [
            { type: 'thinking', thinking: 'The user likes walks.' },
            { type: 'tool_use', name: 'web_search' },
            { type: 'text', text: 'Day one: Fushimi Inari.' },
          ] },
          { sender: 'human', text: 'An old message without blocks.', content: [] },
        ],
      },
      { uuid: 'chat-empty', name: '', chat_messages: [] },
    ],
    'projects/p1.json': { uuid: 'p1', name: 'Novel', prompt_template: 'You edit a novel.' },
    'projects/p2.json': { uuid: 'p2', name: 'How to use Claude', is_starter_project: true },
    'memories.json': [{ conversations_memory: 'The user plans a trip.', project_memories: { p1: 'The novel has two parts.' } }],
    'users.json': [{ uuid: 'u1' }],
  }

  it('reads chats with thinking as reasoning', async () => {
    const result = await readExport(filesOf(files))

    expect(result.source).toBe('claude')
    expect(result.emptyChats).toBe(1)
    expect(result.chats).toHaveLength(1)
    expect(result.chats[0]).toMatchObject({ id: 'chat-1', title: 'Trip plan', createdAt: 1767323045000, updatedAt: 1767326400000 })
    expect(result.chats[0].messages).toEqual([
      { role: 'user', text: 'Plan three days in Kyoto.', createdAt: 1767323045000 },
      { role: 'assistant', text: 'Day one: Fushimi Inari.', createdAt: 1767323070000, reasoning: 'The user likes walks.' },
      { role: 'user', text: 'An old message without blocks.', createdAt: 1767323045000 },
    ])
  })

  it('reads the projects of the user with their memory, and the general memory', async () => {
    const result = await readExport(filesOf(files))

    expect(result.groups).toEqual([{ id: 'p1', kind: 'project', name: 'Novel', instructions: 'You edit a novel.', memory: 'The novel has two parts.' }])
    expect(result.memory).toBe('The user plans a trip.')
  })

  it('reads the projects of an old export from one file', async () => {
    const { 'projects/p1.json': project, 'projects/p2.json': _starter, ...rest } = files
    const result = await readExport(filesOf({ ...rest, 'projects.json': [project] }))

    expect(result.groups.map(group => group.name)).toEqual(['Novel'])
  })
})

describe('readExport with other files', () => {
  it('rejects files of an unknown app', async () => {
    await expect(readExport(filesOf({ 'conversations.json': [{ messages: [] }] }))).rejects.toBeInstanceOf(UnknownExportError)
    await expect(readExport(filesOf({ 'conversations.json': '{ broken' }))).rejects.toBeInstanceOf(UnknownExportError)
    await expect(readExport(filesOf({ 'notes.txt': 'hello' }))).rejects.toBeInstanceOf(UnknownExportError)
  })
})

describe('parseProfileReply', () => {
  it('splits the two parts that the prompt asks for', () => {
    expect(profilePrompt).toContain('## About me')
    expect(profilePrompt).toContain('## About you')

    const reply = '```markdown\n## About me\n- The user writes Rust.\n- The user lives in Tokyo.\n- The user writes Rust.\n\n## About You\nYou answer in short sentences.\nYou use dry humor.\n```'

    expect(parseProfileReply(reply)).toEqual({
      facts: ['The user writes Rust.', 'The user lives in Tokyo.'],
      persona: 'You answer in short sentences.\nYou use dry humor.',
    })
  })

  it('reads a reply without headings as facts', () => {
    expect(parseProfileReply('Here is what I know:\n1. The user writes Rust.\n2) The user has a cat.')).toEqual({
      facts: ['The user writes Rust.', 'The user has a cat.'],
      persona: '',
    })
    expect(parseProfileReply('The user writes Rust.\nThe user has a cat.').facts).toEqual(['The user writes Rust.', 'The user has a cat.'])
    expect(parseProfileReply('  \n')).toEqual({ facts: [], persona: '' })
  })
})
