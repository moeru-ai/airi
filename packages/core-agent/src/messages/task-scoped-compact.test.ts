import type { CompactRequest } from './conversation-compact'
import type { TaskCompactJournal } from './task-scoped-compact'
import type { AssistantTurn, Conversation, Turn } from './types'

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { conversationToChatMessages } from './chat-completions'
import { TaskScopedCompact } from './task-scoped-compact'

function user(id: string, text: string): Turn {
  return { type: 'user', id, content: [{ type: 'text', text }] }
}
function assistant(id: string, text: string, receipt?: string): AssistantTurn {
  return { type: 'assistant', id, status: 'completed', rounds: [{
    id: `${id}/round`,
    content: [{ type: 'text', text }, ...(receipt ? [{ type: 'tool' as const, invocationId: 'read' }] : [])],
    projectionIssues: [],
    toolInvocations: receipt
      ? [{ id: 'read', callId: 'call-read', name: 'readOnly', arguments: '{}', execution: {
          status: 'succeeded',
          output: [{ type: 'text', text: receipt }],
        } }]
      : [],
  }] }
}
function fixture() {
  const tasks = [{ id: 'feature', revision: 'checkout-1/feature/abc' }, { id: 'review', revision: 'review-object/xyz' }]
  const entries: TaskCompactJournal['entries'][number][] = [
    { seq: 1, taskId: null, turn: { type: 'system', authority: 'developer', id: 'policy', content: [{ type: 'text', text: 'Shared policy' }] } },
    { seq: 2, taskId: 'feature', turn: user('goal', 'Implement keyboard navigation') },
    { seq: 3, taskId: 'review', turn: user('goal', 'Review renderer ordering') },
    { seq: 4, taskId: 'feature', turn: assistant('old', 'FEATURE_OBS '.repeat(300), 'exact-feature-receipt') },
    { seq: 5, taskId: 'review', turn: assistant('old', 'REVIEW_OBS '.repeat(300), 'exact-review-receipt') },
    { seq: 6, taskId: 'feature', turn: assistant('latest', 'Feature still needs a keyboard test') },
    { seq: 7, taskId: 'review', turn: assistant('latest', 'Review waiting for line 21') },
  ]
  return { projectId: 'project', sessionId: 'owner/character/session', generation: 'epoch-7', atRequestBoundary: true, tasks, entries }
}

const options = { retainRounds: 1, softLimitBytes: 1 }
const wire = (value: Conversation) => JSON.stringify(conversationToChatMessages(value, true, 'provider/fixture'))
const target: CompactRequest = {
  scope: 'provider/fixture',
  measureContextBytes: value => new TextEncoder().encode(wire(value)).byteLength,
  summarize: async () => 'Summary',
}
const scoped = (source: TaskCompactJournal) => new TaskScopedCompact(() => source, options)

function gate<T>() {
  let release!: (value: T) => void
  const promise = new Promise<T>(resolve => release = resolve)
  return { release, promise }
}

describe('explicit task working sets', () => {
  it('renders only the chosen task and shared policy; default summary scheduling is off', async () => {
    const source = fixture()
    const raw = JSON.stringify(source)
    const compact = scoped(source)
    const summarize = vi.fn(target.summarize)
    await expect(compact.prepare(target)).rejects.toThrow(/Select a task/)
    compact.select('feature')
    const a = conversationToChatMessages(await compact.prepare({ ...target, summarize }))
    compact.select('review')
    const b = conversationToChatMessages(await compact.prepare({ ...target, summarize }))
    expect(a[0]).toEqual({ role: 'developer', content: 'Shared policy' })
    expect(b[0]).toEqual(a[0])
    expect(JSON.stringify(a)).toContain('Implement keyboard navigation')
    expect(JSON.stringify(a)).not.toMatch(/Review |exact-review-receipt/)
    expect(JSON.stringify(b)).toContain('Review renderer ordering')
    expect(JSON.stringify(b)).not.toMatch(/keyboard|exact-feature-receipt/)
    expect(a).toContainEqual({ role: 'tool', content: 'exact-feature-receipt', tool_call_id: 'call-read' })
    expect(b).toContainEqual({ role: 'tool', content: 'exact-review-receipt', tool_call_id: 'call-read' })
    expect(summarize).not.toHaveBeenCalled()
    expect(JSON.stringify(source)).toBe(raw)
  })

  it('rejects a late summary on A → B → A even when both tasks have identical round and call IDs', async () => {
    const compact = scoped(fixture())
    const done = gate<string>()
    const started = gate<AbortSignal>()
    compact.setMode('background')
    compact.select('feature')
    const a = await compact.prepare({ ...target, summarize: (snapshot, signal) => {
      expect(Object.isFrozen(snapshot.turns[0])).toBe(true)
      expect(wire(snapshot)).toContain('exact-feature-receipt')
      expect(wire(snapshot)).not.toContain('Review renderer ordering')
      started.release(signal)
      return done.promise
    } })
    const aSignal = await started.promise
    expect(wire(a)).toContain('FEATURE_OBS')
    compact.select('review')
    expect(aSignal.aborted).toBe(true)
    done.release('WRONG_LATE_FEATURE')
    const bTarget = { ...target, summarize: vi.fn(async () => 'REVIEW_SUMMARY') }
    await compact.prepare(bTarget)
    await vi.waitFor(async () => expect(wire(await compact.prepare(bTarget))).toContain('REVIEW_SUMMARY'))
    const b = wire(await compact.prepare(bTarget))
    expect(b).not.toMatch(/WRONG_LATE_FEATURE|FEATURE_OBS|keyboard|exact-feature-receipt/)
    expect(b).toContain('exact-review-receipt')
    compact.select('feature')
    const fresh = { ...target, summarize: vi.fn(async () => 'FRESH_FEATURE') }
    const recovery = wire(await compact.prepare(fresh))
    expect(recovery).not.toMatch(/REVIEW_SUMMARY|WRONG_LATE_FEATURE/)
    await vi.waitFor(async () => expect(wire(await compact.prepare(fresh))).toContain('FRESH_FEATURE'))
    expect(fresh.summarize).toHaveBeenCalledOnce()
    compact.select('review')
    expect(wire(await compact.prepare(bTarget))).toContain('REVIEW_SUMMARY')
    expect(bTarget.summarize).toHaveBeenCalledOnce()
  })

  it('applies a matching frozen prefix with the appended tail and original tool call/result', async () => {
    const source = fixture()
    const compact = scoped(source)
    compact.select('feature')
    compact.setMode('background')
    const done = gate<string>()
    const started = gate<void>()
    const request = { ...target, summarize: (snapshot: Conversation) => {
      expect(wire(snapshot)).not.toContain('live delta')
      started.release()
      return done.promise
    } }
    await compact.prepare(request)
    await started.promise
    source.entries.push({ seq: 8, taskId: 'feature', turn: user('delta', 'live delta') })
    done.release('OLDER_FEATURE_SUMMARY')
    await vi.waitFor(async () => {
      const rendered = wire(await compact.prepare(request))
      expect(rendered).toContain('OLDER_FEATURE_SUMMARY')
      expect(rendered).toContain('live delta')
      expect(rendered).toContain('exact-feature-receipt')
      expect(rendered).not.toMatch(/FEATURE_OBS|REVIEW_OBS/)
    })
  })

  it('does not return a stale foreground request across an outstanding token count', async () => {
    const compact = scoped(fixture())
    const count = gate<void>()
    const started = gate<void>()
    compact.select('feature')
    compact.setMode('background')
    const pending = compact.prepare({ ...target, tokenSoftLimit: 10, measureContextTokens: async () => {
      started.release()
      await count.promise
      return { source: 'provider-counted', inputTokens: 1, outputReserveTokens: 0, contextWindowTokens: 30, model: 'fixture', providerId: 'local' }
    } })
    await started.promise
    compact.select('review')
    count.release()
    await expect(pending).rejects.toThrow(/selection changed/i)
    expect(wire(await compact.prepare(target))).not.toContain('keyboard')
  })

  it('round-trips actual file bytes into a fresh instance; rehydrates selected records and only their new tail', async () => {
    const source = fixture()
    const original = scoped(source)
    original.select('feature')
    original.setMode('synchronous')
    expect(wire(await original.prepare(target))).toContain('Summary')
    const directory = await mkdtemp(join(tmpdir(), 'airi-task-compact-'))
    try {
      const file = join(directory, 'handoff.json')
      await writeFile(file, await original.exportHandoff(), { flag: 'wx' })
      const stored = await readFile(file, 'utf8')
      expect(Object.keys(JSON.parse(stored)).sort()).toEqual(['generation', 'prefixSha256', 'projectId', 'revision', 'sessionId', 'taskId', 'throughSeq', 'version'])
      expect(stored).not.toMatch(/Summary|receipt|keyboard|call-read|authorization|execution/i)
      const cold = scoped(structuredClone(source))
      await cold.restore('feature', stored)
      expect(wire(await cold.prepare(target))).toContain('exact-feature-receipt')
      original.reset()
      source.entries.push({ seq: 8, taskId: 'review', turn: user('r2', 'unrelated note') }, { seq: 9, taskId: 'feature', turn: user('f2', 'new live evidence') })
      const restarted = scoped(source)
      await restarted.restore('feature', stored)
      const rendered = wire(await restarted.prepare(target))
      expect(rendered).toContain('new live evidence')
      expect(rendered).not.toMatch(/unrelated note|REVIEW_OBS|Summary/)
    }
    finally {
      await rm(directory, { recursive: true })
    }
  })

  it.each(['project', 'session', 'generation', 'revision', 'wrong-task', 'other-membership', 'prefix-edit', 'missing-frontier', 'unknown-field', 'schema', 'digest'] as const)(
    'fails closed for %s rather than keeping the previous selection',
    async (condition) => {
      const source = fixture()
      const warm = scoped(source)
      warm.select('feature')
      let serialized = await warm.exportHandoff()
      const cold = scoped(source)
      cold.select('review')
      let expected = 'feature'
      if (condition === 'project')
        source.projectId += '-other'
      if (condition === 'session')
        source.sessionId += '-other'
      if (condition === 'generation')
        source.generation += '-next'
      if (condition === 'revision')
        source.tasks[0].revision += '-new-HEAD'
      if (condition === 'wrong-task')
        expected = 'review'
      if (condition === 'other-membership')
        source.entries[1].taskId = 'review'
      if (condition === 'prefix-edit')
        source.entries[1].turn = user('goal', 'changed with same turn and sequence')
      if (condition === 'missing-frontier')
        source.entries = source.entries.filter(entry => entry.seq !== 6)
      if (condition === 'unknown-field')
        serialized = JSON.stringify({ ...JSON.parse(serialized), approval: 'allow' })
      if (condition === 'schema')
        serialized = JSON.stringify({ ...JSON.parse(serialized), version: 2 })
      if (condition === 'digest')
        serialized = JSON.stringify({ ...JSON.parse(serialized), prefixSha256: '0'.repeat(64) })
      await expect(cold.restore(expected, serialized)).rejects.toThrow()
      await expect(cold.prepare(target)).rejects.toThrow(/Select a task/)
    },
  )

  // https://github.com/moeru-ai/airi/pull/3853#discussion_r4963489393
  it('preserves handoff bytes at the stored text and identifier limits', async () => {
    const source = fixture()
    source.projectId = ` ${'p'.repeat(1022)} `
    source.entries = []
    const warm = scoped(source)
    warm.select('feature')
    const stored = await warm.exportHandoff()
    const cold = scoped(source)

    await cold.restore('feature', stored.padStart(32768))

    expect(await cold.exportHandoff()).toBe(stored)
  })

  it.each([
    { label: 'a missing identifier', patch: { sessionId: undefined } },
    { label: 'a blank identifier', patch: { generation: ' \t' } },
    { label: 'an identifier beyond the UTF-16 length limit', patch: { projectId: '\u{1F642}'.repeat(513) } },
    { label: 'a negative frontier', patch: { throughSeq: -1 } },
    { label: 'a fractional frontier', patch: { throughSeq: 1.5 } },
    { label: 'a frontier outside the safe integer range', patch: { throughSeq: Number.MAX_SAFE_INTEGER + 1 } },
    { label: 'a non-hex digest', patch: { prefixSha256: 'z'.repeat(64) } },
    { label: 'a short digest', patch: { prefixSha256: 'a'.repeat(63) } },
  ])('rejects a persisted handoff with $label before comparing the live journal', async ({ patch }) => {
    const compact = scoped(fixture())
    compact.select('feature')
    const record: Record<string, unknown> = JSON.parse(await compact.exportHandoff())

    await expect(compact.restore('feature', JSON.stringify({ ...record, ...patch }))).rejects.toThrow('Invalid task handoff')
    await expect(compact.prepare(target)).rejects.toThrow(/Select a task/)
  })

  it('rejects an oversized handoff before JSON decoding', async () => {
    const compact = scoped(fixture())

    await expect(compact.restore('feature', ' '.repeat(32769))).rejects.toThrow('Invalid task handoff')
    await expect(compact.restore('feature', '{')).rejects.toBeInstanceOf(SyntaxError)
  })

  it('fails closed on live changes even after restore, and rejects pending effects from an inactive task', async () => {
    const source = fixture()
    const compact = scoped(source)
    compact.select('review')
    const bytes = await compact.exportHandoff()
    await compact.restore('review', bytes)
    source.tasks[1].revision = 'review-object/changed'
    await expect(compact.prepare(target)).rejects.toThrow(/Stale task binding/)
    compact.select('review')
    source.atRequestBoundary = false
    await expect(compact.prepare(target)).rejects.toThrow(/settled/)
    source.atRequestBoundary = true
    const old = source.entries[3].turn as AssistantTurn
    old.rounds[0].toolInvocations[0].execution = { status: 'pending' }
    await expect(compact.prepare(target)).rejects.toThrow(/pending/)
    await expect(compact.exportHandoff()).rejects.toThrow(/pending/)
  })

  it.each(['sequence', 'task', 'round', 'turn', 'unscoped-user', 'scoped-policy'] as const)('blocks ambiguous %s in the host journal', (problem) => {
    const source = fixture()
    if (problem === 'sequence')
      source.entries[1].seq = 1
    if (problem === 'task')
      source.tasks.push({ ...source.tasks[0] })
    if (problem === 'round')
      (source.entries[5].turn as AssistantTurn).rounds[0].id = 'old/round'
    if (problem === 'turn')
      source.entries[5].turn.id = 'old'
    if (problem === 'unscoped-user')
      source.entries[1].taskId = null
    if (problem === 'scoped-policy')
      source.entries[0].taskId = 'feature'
    expect(() => scoped(source).select('feature')).toThrow()
  })

  it('rejects a counted request over the actual input budget instead of dropping evidence', async () => {
    const compact = scoped(fixture())
    compact.select('feature')
    await expect(compact.prepare({ ...target, measureContextTokens: async () => ({
      source: 'provider-counted',
      inputTokens: 42,
      outputReserveTokens: 1,
      contextWindowTokens: 10,
      model: 'fixture',
      providerId: 'local',
    }) })).rejects.toThrow()
  })
})
