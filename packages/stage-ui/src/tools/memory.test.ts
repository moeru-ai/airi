import type { MemoryEntry, MemoryWrite } from '../types/memory'
import type { ApprovalDecision } from './approval'

import { describe, expect, it, vi } from 'vitest'

import { approvalStates, decideApproval } from './approval'
import { composeAskQuestionsPrompt } from './ask-questions'
import { CHANGE_GENERAL_MEMORY_TOOL_NAME, composeMemoryPrompt, createMemoryApprovalTools, createMemoryTools, FORGET_MEMORY_TOOL_NAME, READ_MEMORY_HISTORY_TOOL_NAME, READ_MEMORY_TOOL_NAME, SHARE_MEMORY_TOOL_NAME, WRITE_MEMORY_TOOL_NAME } from './memory'

const entry: MemoryEntry = { id: 'nickname-id', description: 'What the owner likes to be called.', body: 'Yumeka.', updatedAt: 0 }

function options() {
  return {
    read: vi.fn((id: string) => {
      if (id === 'nickname-id')
        return entry
      if (id === 'own-id')
        return { ...entry, id, persona: 'default' }
    }),
    writeBatch: vi.fn(async (inputs: MemoryWrite[]): Promise<MemoryEntry[] | undefined> => inputs.map(input => ({ ...input, id: input.id ?? `${input.description}-id`, updatedAt: 0 }))),
    forget: vi.fn(async () => true),
  }
}

describe('memory tools', () => {
  it('reads, writes, and forgets through the store bound to the run persona', async () => {
    const bound = options()
    const tools = await createMemoryTools(bound)
    const [read, write, forget] = tools
    const call = { callId: 'call' }

    expect(tools.map(tool => tool.name)).toEqual([READ_MEMORY_TOOL_NAME, WRITE_MEMORY_TOOL_NAME, FORGET_MEMORY_TOOL_NAME])
    // One call reads or writes every entry that the turn needs.
    expect(await read!.execute({ ids: ['nickname-id', 'unknown'] }, call)).toBe('nickname-id (general): Yumeka.\nNo memory entry with id "unknown".')
    // An id changes that entry. A null id adds an entry, and the store gives it an id.
    expect(await write!.execute({ entries: [{ id: 'own-id', description: 'Yumeka.', body: 'Yumeka.' }, { id: null, description: 'Tokyo.', body: 'Tokyo.' }] }, call)).toBe('Saved memory "own-id".\nSaved memory "Tokyo.-id".')
    expect(bound.writeBatch).toHaveBeenCalledExactlyOnceWith([
      { id: 'own-id', description: 'Yumeka.', body: 'Yumeka.' },
      { id: undefined, description: 'Tokyo.', body: 'Tokyo.' },
    ])
    expect(await forget!.execute({ id: 'own-id' }, call)).toBe('Disabled memory "own-id".')
  })

  it.each(['missing', 'nickname-id', ''])('rejects a batch before saving when the update id "%s" is not owned', async (id) => {
    const bound = options()
    const [, write] = await createMemoryTools(bound)
    const entries = [{ id: null, description: 'Tea', body: 'Oolong' }, { id, description: 'Deadline', body: 'Monday' }]
    const result = await write!.execute({ entries }, { callId: 'write' })
    expect(result).toContain('No memories saved.')
    expect(bound.writeBatch).not.toHaveBeenCalled()
  })

  it('refuses to change the same entry twice in one batch', async () => {
    const bound = options()
    const [, write] = await createMemoryTools(bound)
    const change = { id: 'own-id', description: 'Deadline', body: 'Monday' }
    const result = await write!.execute({ entries: [change, { ...change, body: 'Friday' }] }, { callId: 'write' })
    expect(result).toContain('No memories saved.')
    expect(bound.writeBatch).not.toHaveBeenCalled()
  })

  it('reports no successes when the store rejects the batch', async () => {
    const bound = options()
    bound.writeBatch.mockResolvedValue(undefined)
    const [, write] = await createMemoryTools(bound)
    const entries = [{ id: null, description: 'Tea', body: 'Oolong' }, { id: 'own-id', description: 'Deadline', body: 'Friday' }]
    const result = await write!.execute({ entries }, { callId: 'write' })
    expect(result).toContain('No memories saved.')
    expect(result).not.toContain('Saved memory')
    expect(bound.writeBatch).toHaveBeenCalledOnce()
  })

  it('checks the current turn again before each history lookup', async () => {
    const bound = options()
    const canReadHistory = vi.fn(() => true)
    const tools = await createMemoryTools({ ...bound, allowHistory: true, canReadHistory })
    const history = tools.find(tool => tool.name === READ_MEMORY_HISTORY_TOOL_NAME)!
    const read = () => history.execute({ id: 'own-id', revision: null }, { callId: 'history' })
    expect(await read()).toContain('Yumeka')
    canReadHistory.mockReturnValue(false)
    expect(await read()).not.toContain('Yumeka')
    expect(bound.read).toHaveBeenCalledOnce()
  })

  it('reads one requested version of a visible personal memory without disclosing source identifiers', async () => {
    const source = { messageId: 'private-message', sessionId: 'private-session', quote: 'Make it Monday.' }
    const first = { description: 'Drawing', body: 'Saturday', updatedAt: 1 }
    const requestSource = { ...source, messageId: 'private-request', quote: 'Move it to Monday.' }
    const second = { ...first, body: 'Monday', updatedAt: 2, source, requestSource }
    const current = { ...first, id: 'drawing', persona: 'default', body: 'Friday', updatedAt: 3, history: [first, second] }
    const bound = options()
    bound.read.mockReturnValue(current)
    const tools = await createMemoryTools({ ...bound, allowHistory: true, canReadHistory: () => true })
    const history = tools.find(tool => tool.name === READ_MEMORY_HISTORY_TOOL_NAME)!
    const read = (revision: number | null) => history.execute({ id: current.id, revision }, { callId: 'history' })
    expect(await read(1)).toContain('Saturday')
    const middle = await read(2)
    expect(middle).toContain('Monday')
    expect(middle).toContain('Make it Monday.')
    expect(middle).toContain('Move it to Monday.')
    expect(middle).not.toContain('Saturday')
    expect(middle).not.toContain('Friday')
    expect(middle).not.toContain('private-')
    expect(await read(null)).toContain('Friday')
    expect(await read(4)).not.toContain('Friday')
    expect(await read(0)).not.toContain('Saturday')
    bound.read.mockReturnValue({ ...current, disabled: true })
    expect(await read(2)).not.toContain('Monday')
    bound.read.mockReturnValue({ ...current, persona: undefined })
    expect(await read(2)).not.toContain('Monday')
    bound.read.mockReturnValue({ ...current, history: [first, { ...second, source: { ...source, task: true } }] })
    expect(await read(2)).not.toContain('Monday')
    bound.read.mockReturnValue({ ...current, history: [first, { ...second, requestSource: { ...requestSource, task: true } }] })
    expect(await read(2)).not.toContain('Monday')
    bound.read.mockReturnValue(undefined)
    expect(await read(2)).not.toContain('Monday')
  })

  it('keeps historical lookups opt-in and never asks a model to guess a correction', () => {
    const prompt = composeMemoryPrompt('', { history: true })
    expect(prompt).toContain(READ_MEMORY_HISTORY_TOOL_NAME)
    expect(composeMemoryPrompt('')).not.toContain(READ_MEMORY_HISTORY_TOOL_NAME)
    expect(prompt).toContain('Ask which fact')
    expect(composeAskQuestionsPrompt()).toContain('Never guess a memory change')
  })

  it('asks for at least one memory when the batch is empty', async () => {
    const bound = options()
    const [, write] = await createMemoryTools(bound)

    const result = await write!.execute({ entries: [] }, { callId: 'call' })

    expect(result).toBe('No memories saved. Give an entries array with at least one memory.')
    expect(bound.writeBatch).not.toHaveBeenCalled()
  })

  it('asks to remove extra fields beside entries', async () => {
    const bound = options()
    const [, write] = await createMemoryTools(bound)
    const entries = [{ id: null, description: 'Tea', body: 'Oolong' }]

    const result = await write!.execute({ entries, extra: true }, { callId: 'call' })

    expect(result).toBe('No memories saved. Remove unexpected top-level fields.')
    expect(bound.writeBatch).not.toHaveBeenCalled()
  })

  it.each([
    { problem: 'extra field', invalid: { id: null, description: 'Tea', body: 'Oolong', extra: true }, reason: 'must contain only id, description, and body.' },
    { problem: 'missing id', invalid: { description: 'Tea', body: 'Oolong' }, reason: 'needs an id to update a memory or null to add one.' },
    { problem: 'empty description', invalid: { id: null, description: '', body: 'Oolong' }, reason: 'needs a nonblank description.' },
    { problem: 'blank description on update', invalid: { id: 'nickname-id', description: ' \t\n', body: 'Oolong' }, reason: 'needs a nonblank description.' },
    { problem: 'long description', invalid: { id: null, description: 'a'.repeat(151), body: 'Oolong' }, reason: 'exceeds the description limit of 150 characters.' },
    { problem: 'empty body', invalid: { id: null, description: 'Tea', body: '' }, reason: 'needs a nonblank body.' },
    { problem: 'blank body', invalid: { id: null, description: 'Tea', body: '  ' }, reason: 'needs a nonblank body.' },
    { problem: 'long body', invalid: { id: null, description: 'Tea', body: 'a'.repeat(2001) }, reason: 'exceeds the body limit of 2000 characters.' },
  ])('reports $problem before writing any memories', async ({ invalid, reason }) => {
    const bound = options()
    const [, write] = await createMemoryTools(bound)
    const entries = [{ id: null, description: 'Language', body: 'English' }, invalid]

    const result = await write!.execute({ entries }, { callId: 'call' })

    expect(bound.writeBatch).not.toHaveBeenCalled()
    expect(result).toBe(`No memories saved. Entry 2 ${reason}`)
  })

  it('accepts a description and body at their length limits', async () => {
    const bound = options()
    const [, write] = await createMemoryTools(bound)
    const description = '茶'.repeat(150)
    const body = 'a'.repeat(2000)

    await write!.execute({ entries: [{ id: null, description, body }] }, { callId: 'call' })

    expect(bound.writeBatch).toHaveBeenCalledExactlyOnceWith([{ id: undefined, description, body }])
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
    expect(item.properties.description).toMatchObject({ minLength: 1, maxLength: 150, pattern: '\\S' })
    expect(item.properties.body).toMatchObject({ minLength: 1, maxLength: 2000, pattern: '\\S' })
  })

  it('asks for few, plain writes and shows the index', () => {
    expect(composeMemoryPrompt('General:\n- nickname-id: d')).toContain('Memory index:\nGeneral:\n- nickname-id: d')
    expect(composeMemoryPrompt('')).toContain('An index line that already states the fact needs no read.')
    expect(composeMemoryPrompt('')).toContain('Most turns save nothing.')
    expect(composeMemoryPrompt('')).toContain('Never save what a recipe already holds')
    expect(composeMemoryPrompt('')).toContain('The memory index is empty.')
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
    const entries = new Map([own, own2, cat, tuanzi].map(item => [item.id, item]))
    const bound = {
      read: (id: string) => removed.has(id) ? undefined : entries.get(id),
      nameOf: (persona: string) => persona === 'airi' ? 'AIRI' : persona,
      makeGeneral: vi.fn(async () => {}),
      changeGeneral: vi.fn(async () => {}),
    }
    const [share, change] = await createMemoryApprovalTools(bound)
    return { share: share!, change: change!, bound, entries }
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

  it('requires fresh approval after an edit to the entry on the card', async () => {
    const { change, share, bound, entries } = await approvalTools()
    const edit = (entry: MemoryEntry) => {
      entries.set(entry.id, { ...entry, body: 'Edited while waiting.', updatedAt: 2 })
    }
    const forget = { action: 'forget', ids: [cat.id], description: null, body: null }
    const result = await run(change, { changes: [forget] }, { approved: true }, undefined, () => edit(cat))
    expect(result.note).toContain('Request fresh approval')
    expect(bound.changeGeneral).not.toHaveBeenCalled()
    await run(share, { ids: [own.id] }, { approved: true }, undefined, () => edit(own))
    expect(bound.makeGeneral).not.toHaveBeenCalled()
  })

  it('explains what does not fit instead of waiting', async () => {
    const { change } = await approvalTools()
    const problemsOf = async (changes: unknown[]) => (await run(change, { changes })).problems

    expect(await problemsOf([{ action: 'rewrite', ids: ['own-id'], description: 'd', body: 'b' }])).toEqual([`"own-id" is your own entry. Change it with ${WRITE_MEMORY_TOOL_NAME} or ${FORGET_MEMORY_TOOL_NAME}.`])
    expect(await problemsOf([{ action: 'merge', ids: ['cat-id'], description: 'd', body: 'b' }])).toEqual(['A merge needs two or more entries.'])
    expect(await problemsOf([{ action: 'rewrite', ids: ['cat-id', 'tuanzi-id'], description: null, body: null }])).toEqual(['A rewrite changes exactly one entry.', 'A rewrite needs a description and a body.'])
  })
})
