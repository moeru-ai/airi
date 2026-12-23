import type { CompactMode, CompactOptions, CompactRequest } from './conversation-compact'
import type { Conversation, Turn } from './types'

import * as v from 'valibot'

import { assertRetainedContextFits } from './context-token-usage'
import { ConversationCompact } from './conversation-compact'

/** Supplied by the host, not reconstructed from a summary or an imported handoff. */
export interface TaskCompactJournal {
  projectId: string
  sessionId: string
  generation: string
  atRequestBoundary: boolean
  /** A live, task-specific evidence revision (e.g. workspace, branch, HEAD and review object). */
  tasks: readonly { id: string, revision: string }[]
  /** Positive, globally increasing sequences. null is reserved for shared system/developer policy. */
  entries: readonly { seq: number, taskId: string | null, turn: Turn }[]
}

interface Binding {
  projectId: string
  sessionId: string
  generation: string
  taskId: string
  revision: string
}

const MAX_ID_LENGTH = 1024

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && value.trim().length > 0
}

function key({ projectId, sessionId, generation, taskId, revision }: Binding) {
  return JSON.stringify([projectId, sessionId, generation, taskId, revision])
}

function readView(journal: TaskCompactJournal, taskId: string) {
  if (!id(journal.projectId) || !id(journal.sessionId) || !id(journal.generation) || journal.atRequestBoundary !== true)
    throw new Error('Task journal is unbound or not at a settled request boundary')
  const tasks = new Map<string, string>()
  for (const task of journal.tasks) {
    if (!id(task.id) || !id(task.revision) || tasks.has(task.id))
      throw new Error('Invalid or duplicate task binding')
    tasks.set(task.id, task.revision)
  }
  const revision = tasks.get(taskId)
  if (!revision)
    throw new Error('Unknown task or missing live evidence revision')
  const binding: Binding = { projectId: journal.projectId, sessionId: journal.sessionId, generation: journal.generation, taskId, revision }
  const entries: TaskCompactJournal['entries'][number][] = []
  const turns = new Set<string>()
  const rounds = new Set<string>()
  let previous = 0
  for (const entry of journal.entries) {
    const { seq, turn } = entry
    if (!Number.isSafeInteger(seq) || seq <= previous || (entry.taskId !== null && !tasks.has(entry.taskId)))
      throw new Error('Invalid journal sequence or task membership')
    previous = seq
    const sharedPolicy = turn.type === 'system' && (turn.authority === 'system' || turn.authority === 'developer')
    if (sharedPolicy !== (entry.taskId === null))
      throw new Error('Only authoritative shared policy may be unscoped')
    if (turn.type === 'assistant' && turn.rounds.some(round => round.toolInvocations.some(call => call.execution.status === 'pending')))
      throw new Error('A tool result is pending; cannot prepare a task working set')
    if (entry.taskId !== null && entry.taskId !== taskId)
      continue
    if (!id(turn.id) || turns.has(turn.id))
      throw new Error('Duplicate or missing visible turn identity')
    turns.add(turn.id)
    if (turn.type === 'assistant') {
      for (const round of turn.rounds) {
        if (!id(round.id) || rounds.has(round.id))
          throw new Error('Duplicate or missing visible round identity')
        rounds.add(round.id)
      }
    }
    entries.push(entry)
  }
  return { binding, entries }
}

type View = ReturnType<typeof readView>

function prefix(view: View, throughSeq: number) {
  const rows = view.entries.filter(row => row.seq <= throughSeq)
  if ((rows.at(-1)?.seq ?? 0) !== throughSeq)
    throw new Error('Task handoff frontier no longer exists')
  return JSON.stringify([key(view.binding), throughSeq, rows.map(row => [row.seq, row.taskId, row.turn])])
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('')
}

const handoffText = v.pipe(v.string(), v.maxLength(32768))
const handoffId = v.pipe(v.string(), v.maxLength(MAX_ID_LENGTH), v.check(value => value.trim().length > 0))
const handoffFields = v.strictObject({
  version: v.literal(1),
  projectId: handoffId,
  sessionId: handoffId,
  generation: handoffId,
  taskId: handoffId,
  revision: handoffId,
  throughSeq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  prefixSha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
})
const handoffFieldCount = Object.keys(handoffFields.entries).length
const handoffSchema = v.pipe(
  v.unknown(),
  // Strict object validation can read inherited entries. Require each JSON field to be an own key.
  v.check(value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === handoffFieldCount),
  handoffFields,
)

type Handoff = v.InferOutput<typeof handoffSchema>

function parseHandoff(text: string): Handoff {
  if (!v.is(handoffText, text))
    throw new Error('Invalid task handoff')
  const result = v.safeParse(handoffSchema, JSON.parse(text), { abortEarly: true })
  if (!result.success)
    throw new Error('Invalid task handoff')
  return result.output
}

/** Opt-in request adapter. Owns disposable summary caches; never owns the raw journal or dispatches an action. */
export class TaskScopedCompact {
  private mode: CompactMode = 'off'
  // Keep at most the current and previous task. Eviction changes cost, never journal contents.
  private readonly caches = new Map<string, ConversationCompact>()
  private selected?: { binding: Binding, compact: ConversationCompact, controller: AbortController }
  private epoch = 0
  private request = 0

  constructor(private readonly readJournal: () => TaskCompactJournal, private readonly options: CompactOptions) {}

  private leave() {
    this.epoch++
    this.selected?.controller.abort(new Error('Task selection changed'))
    this.selected = undefined
  }

  private enter(binding: Binding) {
    const identity = key(binding)
    let compact = this.caches.get(identity)
    if (compact)
      this.caches.delete(identity)
    else
      compact = new ConversationCompact(this.options)
    compact.setMode(this.mode)
    this.caches.set(identity, compact)
    if (this.caches.size > 2) {
      const [oldest, evicted] = this.caches.entries().next().value!
      evicted.reset()
      this.caches.delete(oldest)
    }
    this.selected = { binding, compact, controller: new AbortController() }
  }

  /** Explicit selection only. A failed switch leaves no previously active task to dispatch by mistake. */
  select(taskId: string) {
    try {
      const { binding } = readView(this.readJournal(), taskId)
      if (!this.selected || key(this.selected.binding) !== key(binding)) {
        this.leave()
        this.enter(binding)
      }
    }
    catch (error) {
      this.leave()
      throw error
    }
  }

  setMode(mode: CompactMode) {
    if (this.mode !== mode) {
      this.request++
      this.mode = mode
      for (const compact of this.caches.values())
        compact.setMode(mode)
    }
  }

  reset() {
    this.leave()
    for (const compact of this.caches.values())
      compact.reset()
    this.caches.clear()
  }

  private current() {
    if (!this.selected)
      throw new Error('Select a task before preparing or saving')
    const view = readView(this.readJournal(), this.selected.binding.taskId)
    if (key(view.binding) !== key(this.selected.binding))
      throw new Error('Stale task binding; inspect live evidence and explicitly reselect')
    return view
  }

  /** Ready summaries are applied by ConversationCompact only at its regular request boundary. */
  async prepare(target: CompactRequest, signal?: AbortSignal): Promise<Conversation> {
    const view = this.current()
    const active = this.selected!
    const request = ++this.request
    const combined = signal ? AbortSignal.any([signal, active.controller.signal]) : active.controller.signal
    combined.throwIfAborted()
    const through = view.entries.at(-1)?.seq ?? 0
    const before = prefix(view, through)
    const source: Conversation = { turns: structuredClone(view.entries.map(entry => entry.turn)) }
    // Only the compactor cache gets the composite key; provider-rendering callbacks retain their native scope.
    const prepared = await active.compact.prepare(source, { ...target, scope: JSON.stringify([key(view.binding), target.scope]) }, combined)
    if (target.measureContextTokens)
      assertRetainedContextFits(await target.measureContextTokens(prepared))
    combined.throwIfAborted()
    if (this.selected !== active || request !== this.request)
      throw new Error('Task request was superseded')
    const now = this.current()
    if ((now.entries.at(-1)?.seq ?? 0) !== through || prefix(now, through) !== before)
      throw new Error('Task journal changed during request preparation; prepare again')
    return prepared
  }

  /** Store these bytes in a trusted host store; they contain no message, tool, authorization or execution state. */
  async exportHandoff(): Promise<string> {
    const view = this.current()
    const epoch = this.epoch
    const throughSeq = view.entries.at(-1)?.seq ?? 0
    const before = prefix(view, throughSeq)
    const prefixSha256 = await digest(before)
    if (epoch !== this.epoch || prefix(this.current(), throughSeq) !== before)
      throw new Error('Task handoff changed while saving')
    return JSON.stringify({ version: 1, ...view.binding, throughSeq, prefixSha256 } satisfies Handoff)
  }

  /** The intended task and current host journal are independent of the stored pointer. Append-only tails are allowed. */
  async restore(expectedTaskId: string, serialized: string): Promise<void> {
    this.leave()
    const epoch = this.epoch
    const handoff = parseHandoff(serialized)
    const view = readView(this.readJournal(), expectedTaskId)
    if (key(handoff) !== key(view.binding))
      throw new Error('Stale or unrelated task handoff')
    const before = prefix(view, handoff.throughSeq)
    if (await digest(before) !== handoff.prefixSha256 || this.epoch !== epoch
      || prefix(readView(this.readJournal(), expectedTaskId), handoff.throughSeq) !== before) {
      throw new Error('Stale or superseded task handoff')
    }
    this.enter(view.binding)
  }
}
