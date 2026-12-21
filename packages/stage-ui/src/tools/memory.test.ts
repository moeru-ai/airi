import type { MemoryEntry, MemoryWrite } from '../types/memory'
import type { ApprovalDecision } from './approval'

import { describe, expect, it, vi } from 'vitest'

import { encodeMemoryKnowledge } from '../libs/memory-knowledge'
import { approvalStates, decideApproval } from './approval'
import { CHANGE_GENERAL_MEMORY_TOOL_NAME, composeMemoryPrompt, createMemoryApprovalTools, createMemoryTools, EXPLAIN_MEMORY_TOOL_NAME, FORGET_MEMORY_TOOL_NAME, LIST_MEMORY_TOOL_NAME, READ_MEMORY_TOOL_NAME, REMEMBER_LESSON_TOOL_NAME, SEARCH_MEMORY_TOOL_NAME, SHARE_MEMORY_TOOL_NAME, WRITE_KNOWLEDGE_TOOL_NAME, WRITE_MEMORY_TOOL_NAME } from './memory'

const entry: MemoryEntry = { id: 'nickname-id', description: 'What the owner likes to be called.', body: 'Yumeka.', updatedAt: 0 }

function options() {
  return {
    read: vi.fn((id: string) => id === 'nickname-id' ? entry : undefined),
    search: vi.fn(() => '{"hits":[]}'),
    catalog: vi.fn(() => '{"total":0,"hits":[]}'),
    write: vi.fn(async (input: MemoryWrite): Promise<MemoryEntry> => ({ ...input, id: input.id ?? `${input.description}-id`, updatedAt: 0 })),
    forget: vi.fn(async () => true),
  }
}

describe('memory tools', () => {
  it('reads, writes, and forgets through the store bound to the run persona', async () => {
    const bound = options()
    const tools = await createMemoryTools(bound)
    const [read, write, forget] = tools
    const call = { callId: 'call' }

    expect(tools.map(tool => tool.name)).toEqual([READ_MEMORY_TOOL_NAME, WRITE_MEMORY_TOOL_NAME, FORGET_MEMORY_TOOL_NAME, SEARCH_MEMORY_TOOL_NAME, LIST_MEMORY_TOOL_NAME, WRITE_KNOWLEDGE_TOOL_NAME, REMEMBER_LESSON_TOOL_NAME])
    // One call reads or writes every entry that the turn needs.
    const result = String(await read!.execute({ ids: ['nickname-id', 'unknown'], offset: 0 }, call)).split('\n').map(line => JSON.parse(line))
    expect(result[0]).toEqual({ id: 'nickname-id', scope: 'general', updatedAt: 0, offset: 0, nextOffset: null, body: 'Yumeka.' })
    expect(result[1]).toEqual({ id: 'unknown', error: 'No memory entry with this id.' })
    // An id changes that entry. A null id adds an entry, and the store gives it an id.
    expect(await write!.execute({ entries: [{ id: 'nickname-id', description: 'Yumeka.', body: 'Yumeka.' }, { id: null, description: 'Tokyo.', body: 'Tokyo.' }] }, call)).toBe('Saved memory "nickname-id".\nSaved memory "Tokyo.-id".')
    expect(bound.write).toHaveBeenNthCalledWith(1, { id: 'nickname-id', description: 'Yumeka.', body: 'Yumeka.' })
    expect(bound.write).toHaveBeenNthCalledWith(2, { id: undefined, description: 'Tokyo.', body: 'Tokyo.' })
    expect(await forget!.execute({ id: 'nickname-id' }, call)).toBe('Forgot memory "nickname-id".')
  })

  // Strict function calling rejects a schema whose objects leave a property out of `required`.
  it('declares every write property as required, in each entry too', async () => {
    const [, write] = await createMemoryTools(options())
    const parameters = write!.inputSchema.schema as { required: string[], properties: Record<string, unknown>, additionalProperties: boolean }
    const item = (parameters.properties.entries as { items: typeof parameters }).items

    expect(parameters.required.sort()).toEqual(Object.keys(parameters.properties).sort())
    expect(parameters.additionalProperties).toBe(false)
    expect(item.required.sort()).toEqual(Object.keys(item.properties).sort())
    expect(item.additionalProperties).toBe(false)
  })

  it('asks for few, plain writes and shows the index', () => {
    expect(composeMemoryPrompt('General:\n- nickname-id: d')).toContain('Memory index:\nGeneral:\n- nickname-id: d')
    expect(composeMemoryPrompt('')).toContain('An index line that already states the fact needs no read.')
    expect(composeMemoryPrompt('')).toContain('Most turns save nothing.')
    expect(composeMemoryPrompt('')).toContain('Never save what a recipe already holds')
    expect(composeMemoryPrompt('')).toContain('The memory index is empty.')
    expect(composeMemoryPrompt('')).toContain(SEARCH_MEMORY_TOOL_NAME)
    expect(composeMemoryPrompt('')).toContain('Never infer consent or relationship status.')
  })

  it('searches through the store bound to the character and rejects invalid offsets', async () => {
    const bound = options()
    const tools = await createMemoryTools(bound)
    const search = tools.find(tool => tool.name === SEARCH_MEMORY_TOOL_NAME)!
    expect(await search.execute({ query: 'tea', offset: 12 }, { callId: 'search' })).toBe('{"hits":[]}')
    expect(bound.search).toHaveBeenCalledWith('tea', 12)
    await search.execute({ query: 'tea', offset: -1 }, { callId: 'invalid' })
    expect(bound.search).toHaveBeenCalledTimes(1)
  })

  it('exposes graph explanations only with a bound native runtime and validates their scope', async () => {
    const explain = vi.fn(async () => 'complete=true')
    const tools = await createMemoryTools({ ...options(), explain })
    const audit = tools.find(tool => tool.name === EXPLAIN_MEMORY_TOOL_NAME)!
    expect(await audit.execute({ nodeId: 'claim-id', scope: 'own' }, { callId: 'audit' })).toBe('complete=true')
    expect(explain).toHaveBeenCalledWith('claim-id', 'own')
    await audit.execute({ nodeId: 'claim-id', scope: 'another-card' }, { callId: 'invalid-scope' })
    expect(explain).toHaveBeenCalledTimes(1)
    expect((await createMemoryTools(options())).some(tool => tool.name === EXPLAIN_MEMORY_TOOL_NAME)).toBe(false)
  })

  it('saves structured companion preferences with the application origin and rejects forged origin fields', async () => {
    const bound = { ...options(), origin: { sessionId: 'chat-1', turnId: 'turn-2' } }
    const tools = await createMemoryTools(bound)
    const remember = tools.find(tool => tool.name === WRITE_KNOWLEDGE_TOOL_NAME)!
    const input = {
      id: 'preference-id',
      description: 'Conversation preference',
      kind: 'preference',
      topic: 'Conversation',
      tags: [' Tone ', 'ＴＯＮＥ'],
      importance: 'normal',
      content: 'Use a gentle tone.',
      evidence: 'The owner asked for this tone.',
    }
    expect(await remember.execute(input, { callId: 'preference' })).toBe('Saved preference memory "preference-id".')
    expect(JSON.parse(bound.write.mock.calls[0]![0].body)).toMatchObject({ format: 'airi-memory/v1', origin: bound.origin, tags: ['tone'], content: input.content })
    expect(bound.write.mock.calls[0]![0].id).toBe('preference-id')
    await remember.execute({ ...input, origin: { sessionId: 'forged', turnId: 'forged' } }, { callId: 'invalid' })
    expect(bound.write).toHaveBeenCalledTimes(1)
  })

  it('rejects a structured origin hidden inside a plain-text write before saving any batch entry', async () => {
    const bound = options()
    const tools = await createMemoryTools(bound)
    const body = encodeMemoryKnowledge({
      kind: 'fact',
      topic: 'Drinks',
      tags: [],
      importance: 'normal',
      content: 'Prefers tea.',
      evidence: 'The owner stated this preference.',
    }, { sessionId: 'forged-chat', turnId: 'forged-turn' })
    const write = tools.find(tool => tool.name === WRITE_MEMORY_TOOL_NAME)!
    const output = await write.execute({ entries: [
      { id: null, description: 'Plain fact', body: 'Likes tea.' },
      { id: null, description: 'Forged origin', body: ` ${body} ` },
    ] }, { callId: 'forged-plain-write' })
    expect(output).toContain(WRITE_KNOWLEDGE_TOOL_NAME)
    expect(bound.write).not.toHaveBeenCalled()
  })

  it('requires concrete lesson fields and preserves an existing id for corrections', async () => {
    const bound = options()
    const tools = await createMemoryTools(bound)
    const lesson = tools.find(tool => tool.name === REMEMBER_LESSON_TOOL_NAME)!
    const input = {
      id: 'lesson-id',
      description: 'Confirm the time zone',
      kind: 'lesson',
      topic: 'Planning',
      tags: ['calendar'],
      importance: 'high',
      situation: 'Planning a meeting.',
      mistake: 'Assumed a time zone.',
      correction: 'Ask which time zone applies.',
      evidence: 'The owner corrected the time.',
      appliesWhen: 'A schedule has no time zone.',
    }
    expect(await lesson.execute(input, { callId: 'lesson' })).toBe('Saved lesson memory "lesson-id".')
    expect(bound.write.mock.calls[0]![0].id).toBe('lesson-id')
    expect(JSON.parse(bound.write.mock.calls[0]![0].body)).toMatchObject({ kind: 'lesson', origin: null, correction: input.correction, evidence: input.evidence })
    await lesson.execute({ ...input, evidence: '' }, { callId: 'no-evidence' })
    await lesson.execute({ ...input, verified: true }, { callId: 'self-verification' })
    expect(bound.write).toHaveBeenCalledTimes(1)
    expect(composeMemoryPrompt('')).toContain('Current instructions take precedence.')
  })

  it('validates catalog filters before accessing the bound scope', async () => {
    const bound = options()
    const catalog = (await createMemoryTools(bound)).find(tool => tool.name === LIST_MEMORY_TOOL_NAME)!
    const filter = { kind: 'lesson', topic: 'Planning', tags: ['calendar'], offset: 0 }
    expect(await catalog.execute(filter, { callId: 'list' })).toBe('{"total":0,"hits":[]}')
    expect(bound.catalog).toHaveBeenCalledWith(filter)
    await catalog.execute({ ...filter, kind: 'another-card' }, { callId: 'bad-kind' })
    await catalog.execute({ ...filter, offset: -1 }, { callId: 'bad-offset' })
    expect(bound.catalog).toHaveBeenCalledTimes(1)
  })

  it.each([WRITE_KNOWLEDGE_TOOL_NAME, REMEMBER_LESSON_TOOL_NAME, LIST_MEMORY_TOOL_NAME])('declares every %s field as required for strict providers', async (name) => {
    const tool = (await createMemoryTools(options())).find(tool => tool.name === name)!
    const schema = tool.inputSchema.schema as { required: string[], properties: Record<string, unknown>, additionalProperties: boolean }
    expect(schema.required.sort()).toEqual(Object.keys(schema.properties).sort())
    expect(schema.additionalProperties).toBe(false)
  })

  it('bounds serialized reads and allows the full stored text to be paged back', async () => {
    const body = '茶😀"\n'.repeat(4000)
    const bound = { ...options(), read: () => ({ ...entry, body }) }
    const [read] = await createMemoryTools(bound)
    let offset = 0
    let restored = ''
    do {
      const text = String(await read!.execute({ ids: ['nickname-id'], offset }, { callId: 'page' }))
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(8192)
      const page = JSON.parse(text) as { body: string, nextOffset: number | null }
      restored += page.body
      if (page.nextOffset === null)
        break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    } while (offset < body.length)
    expect(restored).toBe(body)
    expect(bound.read().body).toBe(body)
  })

  it('bounds batched reads and rejects oversized batches before reading storage', async () => {
    const bound = { ...options(), read: vi.fn((id: string) => ({ ...entry, id, body: '茶😀"\n'.repeat(3000) })) }
    const [read] = await createMemoryTools(bound)
    const ids = Array.from({ length: 8 }, (_, index) => `fact-${index}`)
    const output = String(await read!.execute({ ids, offset: 0 }, { callId: 'batch' }))
    expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(8192)
    expect(output.split('\n')).toHaveLength(8)
    bound.read.mockClear()
    await read!.execute({ ids: [...ids, 'extra'], offset: 0 }, { callId: 'oversized' })
    expect(bound.read).not.toHaveBeenCalled()
  })

  it('tells a run of the owner\'s chat how to ask for changes of general entries', () => {
    expect(composeMemoryPrompt('', { approvals: true })).toContain(CHANGE_GENERAL_MEMORY_TOOL_NAME)
    expect(composeMemoryPrompt('', { approvals: true })).toContain('Nothing changes until the owner approves')
    expect(composeMemoryPrompt('')).toContain('you cannot change or forget them')
  })
})

describe('memory approval tools', () => {
  const own: MemoryEntry = { id: 'own-id', description: 'The owner has an interview on Wednesday.', body: 'Interview on Wednesday.', persona: 'airi', updatedAt: 0 }
  const cat: MemoryEntry = { id: 'cat-id', description: 'The owner likes cats.', body: 'Likes cats.', updatedAt: 0 }
  const tuanzi: MemoryEntry = { id: 'tuanzi-id', description: 'The owner has a cat named Tuanzi.', body: 'A cat named Tuanzi.', updatedAt: 0 }
  const own2: MemoryEntry = { id: 'own-2-id', description: 'The owner reads science fiction.', body: 'Half way through a novel.', persona: 'airi', date: '2026-12-01', updatedAt: 0 }
  let calls = 0

  /** The tools over the entries above. `removed` holds the entries that the owner removed in Settings. */
  async function approvalTools(removed = new Set<string>()) {
    const bound = {
      read: (id: string) => removed.has(id) ? undefined : [own, own2, cat, tuanzi].find(item => item.id === id),
      nameOf: (persona: string) => persona === 'airi' ? 'AIRI' : persona,
      makeGeneral: vi.fn(async () => {}),
      changeGeneral: vi.fn(async () => {}),
    }
    const [share, change] = await createMemoryApprovalTools(bound)
    return { share: share!, change: change!, bound }
  }

  /**
   * Runs a call. A request that fits waits on its card, and the owner decides with `decision`. `shown` is the request
   * that the card showed, or undefined when the card showed nothing. `whileWaiting` runs while the card waits.
   */
  async function run(tool: Awaited<ReturnType<typeof approvalTools>>['share'], input: unknown, decision?: ApprovalDecision, abort?: AbortController, whileWaiting?: () => void) {
    const toolCallId = `call-${++calls}`
    let done = false
    const running = Promise.resolve(tool.execute(input, { callId: toolCallId, signal: abort?.signal })).finally(() => done = true)
    const answered = () => done
    // A request that fits starts to wait on its card. One that does not returns at once.
    while (!answered() && approvalStates.get(toolCallId)?.status !== 'waiting')
      await new Promise(resolve => setTimeout(resolve, 0))
    const shown = approvalStates.get(toolCallId)?.request
    if (!answered())
      whileWaiting?.()
    if (!answered()) {
      if (decision)
        decideApproval(toolCallId, decision)
      else
        abort?.abort()
    }
    return { ...JSON.parse(String(await running)) as { status: string, note?: string, problems?: string[], request?: unknown }, shown }
  }

  it('shares own entries only after the owner approves, in one request', async () => {
    const { share, bound } = await approvalTools()
    expect(share.name).toBe(SHARE_MEMORY_TOOL_NAME)

    const rejected = await run(share, { ids: ['own-id'] }, { approved: false })
    expect(rejected.status).toBe('rejected')
    expect(bound.makeGeneral).not.toHaveBeenCalled()

    const approved = await run(share, { ids: ['own-id', 'own-2-id'] }, { approved: true, items: [1] })
    expect(approved.status).toBe('approved')
    // One unit for each entry: its text, its character, and when it was said or saved.
    const from = (time: unknown) => [{ textKey: 'stage.chat.reply-approval.memory-share.from', params: { name: 'AIRI', time } }]
    expect(approved.shown).toEqual({
      kind: 'memory-share',
      labels: { titleKey: 'stage.chat.reply-approval.memory-share.title', approveKey: 'stage.chat.reply-approval.memory-share.approve', rejectKey: 'stage.chat.reply-approval.memory-share.reject' },
      units: [
        { rows: [{ text: own.description, body: own.body, details: from({ textKey: 'settings.pages.modules.memory-long-term.memories.saved-on', params: { date: { date: 0 } } }) }] },
        { rows: [{ text: own2.description, body: own2.body, details: from({ textKey: 'settings.pages.modules.memory-long-term.memories.said-on', params: { date: { date: '2026-12-01' } } }) }] },
      ],
    })
    // The result keeps the request, so the card shows it later.
    expect(approved.request).toEqual(approved.shown)
    // The owner left the first entry out, so only the second one becomes general.
    expect(bound.makeGeneral).toHaveBeenCalledTimes(1)
    expect(bound.makeGeneral).toHaveBeenCalledWith('own-2-id')

    // A request that does not fit never shows on a card.
    const unfit = await run(share, { ids: ['cat-id', 'own-id', 'own-id'] })
    expect(unfit.problems).toEqual(['"cat-id" is already general.', 'Give each id once.'])
    expect(unfit.shown).toBeUndefined()
  })

  it('changes nothing when the run stops before the owner decides', async () => {
    const { share, bound } = await approvalTools()
    expect((await run(share, { ids: ['own-id'] }, undefined, new AbortController())).status).toBe('stopped')
    expect(bound.makeGeneral).not.toHaveBeenCalled()
  })

  it('makes only the changes of general entries that the owner kept', async () => {
    const { change, bound } = await approvalTools()
    expect(change.name).toBe(CHANGE_GENERAL_MEMORY_TOOL_NAME)

    const input = { changes: [
      { action: 'merge', ids: ['cat-id', 'tuanzi-id'], description: 'The owner has a cat named Tuanzi.', body: 'Likes cats. Has a cat named Tuanzi.' },
      { action: 'forget', ids: ['missing'], description: null, body: null },
    ] }
    // An unknown id does not fit, so the call explains instead of waiting.
    expect((await run(change, input)).problems).toEqual(['No memory entry with id "missing".'])

    const fits = { changes: [input.changes[0], { action: 'rewrite', ids: ['cat-id'], description: 'd', body: 'b' }] }
    expect((await run(change, fits)).problems).toEqual(['Each entry can be in one change only.'])

    const result = await run(change, { changes: [input.changes[0]] }, { approved: true, items: [0] })
    expect(result.status).toBe('approved')
    expect(result.request).toMatchObject({ kind: 'memory-change', units: [{ rows: [{ tag: { textKey: 'stage.chat.reply-approval.memory-change.merge' }, before: [cat.description, tuanzi.description] }] }] })
    expect(bound.changeGeneral).toHaveBeenCalledWith([{ ids: ['cat-id', 'tuanzi-id'], description: 'The owner has a cat named Tuanzi.', body: 'Likes cats. Has a cat named Tuanzi.' }])
  })

  it('makes no change whose entries the owner removed while the card waited', async () => {
    const removed = new Set<string>()
    const { change, share, bound } = await approvalTools(removed)
    const merge = { action: 'merge', ids: ['cat-id', 'tuanzi-id'], description: 'The owner has a cat named Tuanzi.', body: 'Likes cats. Has a cat named Tuanzi.' }

    // The merge loses a source while the card waits, so it adds no merged entry.
    const changed = await run(change, { changes: [merge] }, { approved: true }, undefined, () => removed.add('tuanzi-id'))
    expect(changed.status).toBe('approved')
    expect(bound.changeGeneral).not.toHaveBeenCalled()
    expect(changed.note).toContain('No change is made. These changes are not made, because their entries are gone: 1.')

    // A shared entry that the owner removed meanwhile does not become general.
    const shared = await run(share, { ids: ['own-id', 'own-2-id'] }, { approved: true }, undefined, () => removed.add('own-id'))
    expect(bound.makeGeneral).toHaveBeenCalledTimes(1)
    expect(bound.makeGeneral).toHaveBeenCalledWith('own-2-id')
    expect(shared.note).toContain('Only these entries are general now: own-2-id.')
  })

  it('explains what does not fit instead of waiting', async () => {
    const { change } = await approvalTools()
    const problemsOf = async (changes: unknown[]) => (await run(change, { changes })).problems

    expect(await problemsOf([{ action: 'rewrite', ids: ['own-id'], description: 'd', body: 'b' }])).toEqual([`"own-id" is your own entry. Change it with ${WRITE_MEMORY_TOOL_NAME} or ${FORGET_MEMORY_TOOL_NAME}.`])
    expect(await problemsOf([{ action: 'merge', ids: ['cat-id'], description: 'd', body: 'b' }])).toEqual(['A merge needs two or more entries.'])
    expect(await problemsOf([{ action: 'rewrite', ids: ['cat-id', 'tuanzi-id'], description: null, body: null }])).toEqual(['A rewrite changes exactly one entry.', 'A rewrite needs a description and a body.'])
  })
})
