import type { ExportFiles } from './types'

import { describe, expect, it } from 'vitest'

import { parseProfileReply, profilePromptFor, readExport, UnknownExportError } from './index'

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

describe('readExport with a DeepSeek export', () => {
  const chat = {
    id: 'ds-chat-1',
    title: 'Prime numbers',
    inserted_at: '2026-02-01T10:00:00.000Z',
    updated_at: '2026-02-01T10:05:00.000Z',
    mapping: {
      root: { id: 'root', parent: null, children: ['1'], message: null },
      1: {
        id: '1',
        parent: 'root',
        children: ['2', '3'],
        message: {
          model: 'deepseek-reasoner',
          inserted_at: '2026-02-01T10:00:01.000Z',
          fragments: [{ type: 'REQUEST', content: 'Is 97 prime?' }],
        },
      },
      2: {
        id: '2',
        parent: '1',
        children: [],
        message: {
          model: 'deepseek-reasoner',
          inserted_at: '2026-02-01T10:00:05.000Z',
          fragments: [{ type: 'RESPONSE', content: 'Old branch answer.' }],
        },
      },
      3: {
        id: '3',
        parent: '1',
        children: [],
        message: {
          model: 'deepseek-reasoner',
          inserted_at: '2026-02-01T10:00:10.000Z',
          fragments: [
            { type: 'THINK', content: 'Check divisors up to 9.' },
            { type: 'SEARCH', content: 'ignored search fragment' },
            { type: 'RESPONSE', content: 'Yes, 97 is prime.' },
          ],
        },
      },
    },
  }

  it('reads the newest branch, with THINK fragments as reasoning', async () => {
    const empty = {
      id: 'ds-empty',
      title: '',
      inserted_at: '2026-02-01T11:00:00.000Z',
      mapping: { root: { id: 'root', parent: null, children: [], message: null } },
    }
    const result = await readExport(filesOf({ 'export/conversations.json': [chat, empty] }))

    expect(result.source).toBe('deepseek')
    expect(result.emptyChats).toBe(1)
    expect(result.chats).toHaveLength(1)
    expect(result.chats[0]).toMatchObject({
      id: 'ds-chat-1',
      title: 'Prime numbers',
      createdAt: 1769940000000,
      updatedAt: 1769940300000,
    })
    expect(result.chats[0].messages).toEqual([
      { role: 'user', text: 'Is 97 prime?', createdAt: 1769940001000 },
      { role: 'assistant', text: 'Yes, 97 is prime.', createdAt: 1769940010000, reasoning: 'Check divisors up to 9.' },
    ])
  })

  it('reads a renamed single JSON file', async () => {
    const result = await readExport(filesOf({ 'deepseek-backup.json': { conversations: [chat] } }))

    expect(result.source).toBe('deepseek')
    expect(result.chats).toHaveLength(1)
  })
})

describe('readExport with a Grok export', () => {
  const grokData = {
    projects: [
      { id: 'proj-1', name: 'Research', custom_instructions: 'Cite primary sources.' },
    ],
    conversations: [
      {
        conversation: {
          id: 'grok-1',
          title: 'Orbital mechanics',
          create_time: '2026-03-01T08:00:00.000Z',
          modify_time: '2026-03-01T08:10:00.000Z',
          workspace_id: 'proj-1',
        },
        responses: [
          {
            response: {
              _id: 'r1',
              sender: 'human',
              message: 'Explain Hohmann transfer.',
              create_time: { $date: { $numberLong: '1772352000000' } },
            },
          },
          {
            response: {
              _id: 'r2',
              parent_response_id: 'r1',
              sender: 'ASSISTANT',
              message: 'Old draft reply.',
              create_time: { $date: { $numberLong: '1772352010000' } },
            },
          },
          {
            response: {
              _id: 'r3',
              parent_response_id: 'r1',
              sender: 'grok-3',
              message: 'It uses two engine burns on an elliptical orbit.',
              thinking_trace: 'Start with delta-v overview.',
              create_time: { $date: { $numberLong: '1772352020000' } },
            },
          },
          {
            response: {
              _id: 'r4',
              parent_response_id: 'r3',
              sender: 'human',
              message: 'Deleted draft.',
              soft_deleted: true,
              create_time: { $date: { $numberLong: '1772352030000' } },
            },
          },
        ],
      },
      {
        conversation: { id: 'grok-empty', title: 'Empty' },
        responses: [],
      },
    ],
  }

  it('reads prod-grok-backend.json with branches, MongoDB dates, thinking traces, and projects', async () => {
    const result = await readExport(filesOf({
      'ttl/30d/export_data/user-1/prod-grok-backend.json': grokData,
      'ttl/30d/export_data/user-1/other.json': { unrelated: true },
    }))

    expect(result.source).toBe('grok')
    expect(result.emptyChats).toBe(1)
    expect(result.groups).toEqual([{ id: 'proj-1', kind: 'project', name: 'Research', instructions: 'Cite primary sources.' }])
    expect(result.chats).toHaveLength(1)
    expect(result.chats[0]).toMatchObject({
      id: 'grok-1',
      title: 'Orbital mechanics',
      groupId: 'proj-1',
      createdAt: 1772352000000,
      updatedAt: 1772352600000,
    })
    expect(result.chats[0].messages).toEqual([
      { role: 'user', text: 'Explain Hohmann transfer.', createdAt: 1772352000000 },
      {
        role: 'assistant',
        text: 'It uses two engine burns on an elliptical orbit.',
        createdAt: 1772352020000,
        reasoning: 'Start with delta-v overview.',
      },
    ])
  })

  it('reads a linear renamed Grok JSON export in chronological order', async () => {
    const result = await readExport(filesOf({
      'my-grok-export.json': {
        conversations: [{
          conversation: { id: 'grok-2', title: 'Linear chat' },
          responses: [
            { response: { sender: 'assistant', message: 'Hi there.', create_time: '2026-03-02T00:00:05.000Z' } },
            { response: { sender: 'human', message: 'Hello.', create_time: '2026-03-02T00:00:00.000Z' } },
          ],
        }],
      },
    }))

    expect(result.source).toBe('grok')
    expect(result.chats[0].messages.map(message => [message.role, message.text])).toEqual([
      ['user', 'Hello.'],
      ['assistant', 'Hi there.'],
    ])
  })
})

describe('readExport with a SillyTavern export', () => {
  const jsonl = [
    JSON.stringify({ user_name: 'Lin', character_name: 'Aria', create_date: '2026-06-06@12h00m00s', chat_metadata: { title: 'Evening tea' } }),
    JSON.stringify({ name: 'System', is_user: false, is_system: true, mes: 'Hidden note.', send_date: '2026-06-06T12:00:01.000Z' }),
    JSON.stringify({ name: 'Lin', is_user: true, is_system: false, mes: 'Good evening.', send_date: '1780747205000' }),
    JSON.stringify({
      name: 'Aria',
      is_user: false,
      is_system: false,
      mes: 'Welcome back. Tea is ready.',
      send_date: 'February 20, 2024 12:34pm',
      extra: { reasoning: 'Keep the greeting warm.' },
    }),
  ].join('\n')

  it('reads .jsonl chats with metadata, reasoning, and skips system messages and macOS metadata files', async () => {
    const emptyJsonl = JSON.stringify({ user_name: 'Lin', character_name: 'EmptyChar', chat_metadata: {} })
    const result = await readExport(filesOf({
      'chats/Aria/2026-06-06.jsonl': jsonl,
      'chats/Empty/empty.jsonl': emptyJsonl,
      '__MACOSX/chats/Aria/._2026-06-06.jsonl': 'not json',
    }))

    expect(result.source).toBe('sillytavern')
    expect(result.emptyChats).toBe(1)
    expect(result.chats).toHaveLength(1)
    expect(result.chats[0]).toMatchObject({
      id: 'chats/Aria/2026-06-06.jsonl',
      title: 'Evening tea',
    })
    expect(result.chats[0].createdAt).toBeTypeOf('number')
    expect(result.chats[0].messages).toHaveLength(2)
    expect(result.chats[0].messages[0]).toEqual({
      role: 'user',
      text: 'Good evening.',
      createdAt: 1780747205000,
    })
    expect(result.chats[0].messages[1]).toMatchObject({
      role: 'assistant',
      text: 'Welcome back. Tea is ready.',
      reasoning: 'Keep the greeting warm.',
    })
    expect(result.chats[0].messages[1].createdAt).toBeTypeOf('number')
  })

  it('reads headerless Character.AI-style SillyTavern .jsonl files and falls back to file stem as title', async () => {
    const headerless = [
      JSON.stringify({ is_user: true, mes: 'Hello!' }),
      JSON.stringify({ is_user: false, mes: 'Hi there.' }),
    ].join('\n')
    const result = await readExport(filesOf({ 'aria-history.jsonl': headerless }))

    expect(result.source).toBe('sillytavern')
    expect(result.chats[0].title).toBe('aria-history')
    expect(result.chats[0].messages).toEqual([
      { role: 'user', text: 'Hello!', createdAt: undefined },
      { role: 'assistant', text: 'Hi there.', createdAt: undefined },
    ])
  })
})

describe('readExport with other files', () => {
  it('rejects files of an unknown app', async () => {
    await expect(readExport(filesOf({ 'conversations.json': [{ messages: [] }] }))).rejects.toBeInstanceOf(UnknownExportError)
    await expect(readExport(filesOf({ 'conversations.json': '{ broken' }))).rejects.toBeInstanceOf(UnknownExportError)
    await expect(readExport(filesOf({ 'notes.txt': 'hello' }))).rejects.toBeInstanceOf(UnknownExportError)
    await expect(readExport(filesOf({ 'dataset.jsonl': '{"messages":[{"role":"user","content":"hi"}]}\n' }))).rejects.toBeInstanceOf(UnknownExportError)
  })
})

describe('parseProfileReply', () => {
  it('reads the categories, the evidence, the part about the assistant, and the source', () => {
    const reply = [
      '```markdown',
      '## 1. Demographics',
      '* The name of the user is Lin.',
      '    * Evidence: The user said "call me Lin". Date: [2026-03-01].',
      '* The user writes Rust.',
      '## 2. Interests and preferences',
      '- The user likes long walks.',
      '  - **Evidence:** The user said "I walk each morning".',
      '  - Date: [2026-04-02].',
      '**5. Instructions**',
      '* The assistant must answer with code first.',
      '## 6. About You',
      'You answer in short sentences.',
      'You use dry humor.',
      '',
      'Import source: ChatGPT.',
      '```',
    ].join('\n')

    expect(parseProfileReply(reply)).toEqual({
      facts: [
        { category: 'demographics', text: 'The name of the user is Lin.', evidence: 'The user said "call me Lin". Date: [2026-03-01].', date: '2026-03-01' },
        { category: 'demographics', text: 'The user writes Rust.' },
        { category: 'interests', text: 'The user likes long walks.', evidence: 'The user said "I walk each morning".\nDate: [2026-04-02].', date: '2026-04-02' },
        { category: 'instructions', text: 'The assistant must answer with code first.' },
      ],
      persona: 'You answer in short sentences.\nYou use dry humor.',
      source: 'ChatGPT',
    })
  })

  it('reads a reply to the Chinese prompt', () => {
    const reply = [
      '好的，以下是整理的信息：',
      '## 1. 人口统计信息',
      '* 用户的名字是小林。',
      '    * 依据：用户说“叫我小林”。日期：[2026-03-01]。',
      '## 3. 人际关系',
      '* 用户有一只叫年糕的猫。',
      '## 6. 关于你',
      '你说话简短直接。',
      '导入来源：Claude',
    ].join('\n')

    expect(parseProfileReply(reply)).toEqual({
      facts: [
        { category: 'demographics', text: '用户的名字是小林。', evidence: '用户说“叫我小林”。日期：[2026-03-01]。', date: '2026-03-01' },
        { category: 'relationships', text: '用户有一只叫年糕的猫。' },
      ],
      persona: '你说话简短直接。',
      source: 'Claude',
    })
  })

  it('writes each prompt with the headings and the labels that the reader knows', () => {
    const english = profilePromptFor('en')
    const chinese = profilePromptFor('zh-Hans')

    expect(english).toContain('## 1. Demographics')
    expect(english).toContain('Import source: <name>')
    expect(chinese).toContain('## 5. 指令')
    expect(chinese).toContain('导入来源：<name>')
    expect(profilePromptFor('ja')).toBe(english)
    // The example entry of each prompt reads as one fact with its evidence.
    expect(parseProfileReply(`## 1. Demographics\n${english.slice(english.indexOf('* The name'), english.indexOf('Output only'))}`).facts).toEqual([
      { category: 'demographics', text: 'The name of the user is <name>.', evidence: 'The user said "call me <name>". Date: [YYYY-MM-DD].' },
    ])
  })

  // ROOT CAUSE:
  //
  // If an entry ends with a colon and the reply lists its items on the next lines, each item became a fact of its
  // own, and the evidence of the whole list went to the last item.
  // This happened because the reader took each line at the depth of the entry as a new entry.
  //
  // We fixed this by keeping the entry open after its colon. The lines under it join the entry as one sentence,
  // until the evidence or the next whole sentence.
  it('joins an entry that ends with a colon and the list under it into one fact', () => {
    const reply = [
      '## 2. 兴趣和偏好',
      '* 用户长期关注开源项目。',
      '- 依据：用户维护多个开源仓库。日期：[2026-03-01]',
      '',
      '* 用户常用的语言包括：',
      '',
      '- Rust',
      '- Go',
      '- Swift / SwiftUI',
      '- 依据：用户提供的技术栈。日期：[2026-03-02]',
      '',
      '* 用户偏好函数式风格。',
      '- 依据：用户说“少用类”。日期：[2026-03-03]',
    ].join('\n')

    expect(parseProfileReply(reply).facts).toEqual([
      { category: 'interests', text: '用户长期关注开源项目。', evidence: '用户维护多个开源仓库。日期：[2026-03-01]', date: '2026-03-01' },
      { category: 'interests', text: '用户常用的语言包括：Rust、Go、Swift / SwiftUI', evidence: '用户提供的技术栈。日期：[2026-03-02]', date: '2026-03-02' },
      { category: 'interests', text: '用户偏好函数式风格。', evidence: '用户说“少用类”。日期：[2026-03-03]', date: '2026-03-03' },
    ])
  })

  it('reads the list of an entry at each depth, and ends it at the next whole sentence or heading', () => {
    const reply = [
      '## 2. Interests and preferences',
      '* The user works with:',
      '    * Rust for',
      '      services',
      '    * Go',
      '    * Evidence: The user listed the stack. Date: [2026-03-02].',
      '* The user reads:',
      'science fiction',
      'history',
      '* The user likes long walks.',
      '* The user plays:',
      '## 3. Relationships',
      '* The user has a sister.',
    ].join('\n')

    expect(parseProfileReply(reply).facts).toEqual([
      { category: 'interests', text: 'The user works with: Rust for services, Go', evidence: 'The user listed the stack. Date: [2026-03-02].', date: '2026-03-02' },
      { category: 'interests', text: 'The user reads: science fiction, history' },
      { category: 'interests', text: 'The user likes long walks.' },
      { category: 'interests', text: 'The user plays:' },
      { category: 'relationships', text: 'The user has a sister.' },
    ])
  })

  it('reads a bold heading after its number, and keeps the facts under an unknown heading', () => {
    const reply = [
      'Here is the summary.',
      '## 0. Profile',
      '* The user has a cat.',
      '    * Evidence: The user said "my cat".',
      '## 1. **Demographics**',
      '* The user is Lin.',
      '## 6. __About you__',
      'You answer briefly.',
    ].join('\n')

    expect(parseProfileReply(reply)).toEqual({
      facts: [{ category: 'other', text: 'The user has a cat.' }, { category: 'demographics', text: 'The user is Lin.' }],
      persona: 'You answer briefly.',
    })
  })

  it('joins a wrapped line to the line that it continues', () => {
    const reply = [
      '## 2. Interests and preferences',
      '* The user writes Rust',
      '  for embedded devices.',
      '    * Evidence: The user said "I write Rust',
      '      for embedded devices". Date: [2026-03-01].',
      '* The user has a cat.',
    ].join('\n')

    expect(parseProfileReply(reply).facts).toEqual([
      { category: 'interests', text: 'The user writes Rust for embedded devices.', evidence: 'The user said "I write Rust for embedded devices". Date: [2026-03-01].', date: '2026-03-01' },
      { category: 'interests', text: 'The user has a cat.' },
    ])
  })

  it('takes the day of a fact from its evidence, and no day from the placeholder or an impossible date', () => {
    const reply = [
      '## 4. Dated events, projects, and plans',
      '* The user moved.',
      '    * Evidence: The user said "I moved". Date: 2026-04-12',
      '* The user plans a trip.',
      '    * Evidence: The user said "next year". Date: [YYYY-MM-DD].',
      '* The user has a deadline.',
      '    * Evidence: The user said "soon". Date: [2026-13-40].',
    ].join('\n')

    expect(parseProfileReply(reply).facts.map(fact => fact.date)).toEqual(['2026-04-12', undefined, undefined])
  })

  it('takes the day after the date label, not a day inside the quoted words', () => {
    const reply = [
      '## 4. Dated events, projects, and plans',
      '* The user plans a trip.',
      '    * Evidence: The user said "my trip starts on 2027-06-01". Date: [2026-04-12].',
      '* The user has a deadline.',
      '    * Evidence: The user said "the update is due on 2027-01-15". Date: [YYYY-MM-DD].',
      '* 用户要搬家。',
      '    * 依据：用户说“2027-03-01 搬家”。日期：[2026-05-20]。',
      '* The user moved.',
      '    * Evidence: The user said "I moved on 2025-11-02" on 2026-01-03.',
    ].join('\n')

    expect(parseProfileReply(reply).facts.map(fact => fact.date)).toEqual(['2026-04-12', undefined, '2026-05-20', '2026-01-03'])
  })

  it('reads a reply without headings as facts of no category', () => {
    expect(parseProfileReply('Here is what I know:\n1. The user writes Rust.\n2) The user has a cat.\n1. The user writes Rust.')).toEqual({
      facts: [{ category: 'other', text: 'The user writes Rust.' }, { category: 'other', text: 'The user has a cat.' }],
      persona: '',
    })
    expect(parseProfileReply('The user writes Rust.\nThe user has a cat.').facts.map(fact => fact.text)).toEqual(['The user writes Rust.', 'The user has a cat.'])
    expect(parseProfileReply('  \n')).toEqual({ facts: [], persona: '' })
  })
})
