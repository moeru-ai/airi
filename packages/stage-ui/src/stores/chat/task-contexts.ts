import type { ChatHistoryItem, ChatOrchestratorSendOptions, SystemTurn, TaskCompactJournal } from '@proj-airi/core-agent'
import type { GenerationRequest } from '@proj-airi/provider-inference'

import type { ChatTaskScopeMarker } from '../../database/repos/chat-sessions.repo'

import { assertTaskRoundProvenance, invocationsOf, TaskScopedCompact } from '@proj-airi/core-agent'
import { rawLocalStorage } from '@proj-airi/stage-shared/storage'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import * as v from 'valibot'

import { taskContextStorageKey as key, taskScopeMarkerSchema } from '../../libs/task-context-storage'
import { assertTaskUserMedia } from './task-context-media'
import { TaskContextError } from './task-errors'
import { resolveTaskEvidence, TASK_EVIDENCE_LIMIT, taskEvidenceEventSchema, taskEvidenceKey, taskEvidenceText, taskEvidenceTurn, textDigest } from './task-evidence'

export { TASK_CONTEXT_STORAGE_PREFIX } from '../../libs/task-context-storage'

const id = v.pipe(v.string(), v.minLength(1), v.maxLength(512))
const memberSchema = v.strictObject({ id, taskId: id, role: v.picklist(['user', 'assistant']) })
const taskSchema = v.strictObject({
  id,
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  handoff: v.pipe(v.string(), v.minLength(1), v.maxLength(32768)),
  pending: v.optional(id),
  provider: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(2048))),
  exactEvidence: v.optional(v.pipe(v.array(taskEvidenceEventSchema), v.maxLength(TASK_EVIDENCE_LIMIT))),
})
const stateSchema = v.strictObject({
  version: v.literal(1),
  enabled: v.boolean(),
  incarnation: id,
  selectionEpoch: id,
  selectedId: v.optional(id),
  tasks: v.pipe(v.array(taskSchema), v.maxLength(32)),
  members: v.array(memberSchema),
})
type State = v.InferOutput<typeof stateSchema>
type Task = v.InferOutput<typeof taskSchema>
type Stored = Extract<ChatHistoryItem, { role: 'user' | 'assistant' }> & { id: string }

export class TaskContextBusyError extends Error {}

interface Binding {
  sessionId: string
  actor: string
  createdAt: number
  generation: number
}

interface Ports {
  activeSession: () => string
  binding: (sessionId: string) => Binding | undefined
  messages: (sessionId: string) => ChatHistoryItem[]
  projectedMessages?: (sessionId: string) => ChatHistoryItem[]
  readMarker: (sessionId: string) => Promise<unknown>
  writeMarker: (sessionId: string, marker: ChatTaskScopeMarker) => Promise<void>
}

export interface TaskContextRequest extends NonNullable<ChatOrchestratorSendOptions['contextScope']> {
  readonly exactEvidence?: SystemTurn
  readonly exactRevision: string
  readonly reviewRoute: Readonly<{ providerId?: string, model: string }>
  assertReviewProvider: (route: TaskProviderRoute) => Promise<void>
  assertSummaryCurrent: () => void
  assertSummaryProvider: (route: TaskProviderRoute) => Promise<void>
  assertProvider: (scope: string, route: TaskProviderRoute) => Promise<void>
  release: () => void
}

interface TaskProviderRoute {
  providerId?: string
  request: GenerationRequest
  headers?: HeadersInit
}

function taskIdentity(state: State, taskId: string) {
  return JSON.stringify([state.incarnation, taskId])
}

async function routeIdentity({ providerId, request, headers: overrides }: TaskProviderRoute) {
  const { apiKey, baseURL, headers: configured, model } = request.config
  const endpoint = new URL(baseURL)
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
    throw new TaskContextError('provider-url', 'Task working sets require a stateless provider URL without embedded credentials or query')
  if (request.protocol === 'responses' && request.webSearch)
    throw new TaskContextError('provider-tools', 'Task-scoped Responses cannot resume provider-managed tools')

  const headers = new Headers(configured)
  new Headers(overrides).forEach((value, key) => headers.set(key, value))
  // Only a local proof tag is kept in the native scope. Raw credentials are never saved to the journal or rendered.
  const credentialInput = JSON.stringify([request.protocol, apiKey ?? null, [...headers]])
  const tag = await textDigest(credentialInput)
  return { providerId, endpoint: String(baseURL), model, tag }
}

/** Compare the same JSON across reloads regardless of object insertion order in IndexedDB. */
function stableJson(value: unknown) {
  return JSON.stringify(value, (_name, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    return value
  })
}

/** Fields that enter the prompt, rather than incidental UI state and statistics. */
function evidence(message: Stored) {
  if (message.role === 'assistant')
    return stableJson([message.generationTranscript, message.interrupted, message.completedAt])
  return stableJson([message.content, message.createdAt, message.replyToMessageId, message.notice, message.skills, message.tools, ...(message.audioTranscripts?.length ? [message.audioTranscripts] : []), ...(message.invoked?.length ? [message.invoked] : [])])
}

function decode(raw: string | null) {
  if (raw === null)
    return undefined
  const state = v.parse(stateSchema, JSON.parse(raw))
  const ids = new Set(state.tasks.map(task => task.id))
  if (ids.size !== state.tasks.length || (state.selectedId !== undefined && !ids.has(state.selectedId))
    || state.members.some(row => !ids.has(row.taskId)) || new Set(state.members.map(row => row.id)).size !== state.members.length) {
    throw new TaskContextError('invalid-index', 'Invalid task working-set index')
  }
  return state
}

function view(state: State, taskId: string, messages: ChatHistoryItem[]) {
  const rows = state.members.filter(member => member.taskId === taskId)
  const positions = new Map(rows.map((member, index) => [member.id, { role: member.role, index }]))
  const selected: Stored[] = []
  for (const message of messages) {
    const position = message.id && positions.get(message.id)
    if (!position)
      continue
    if (message.role !== position.role || position.index !== selected.length)
      throw new TaskContextError('history-reordered', 'Task history was reordered or contains a duplicate identity')
    selected.push(message as Stored)
  }
  if (selected.length !== rows.length)
    throw new TaskContextError('history-edited', 'Task history is unavailable or was edited; inspect the original chat')
  return selected
}

function validateInputs(records: Stored[], bound: Binding, state: State, task: Task) {
  for (const message of records) {
    if (message.role === 'user') {
      if (message.notice || invocationsOf(message).length)
        throw new TaskContextError('notice-or-recipe', 'A task working set cannot use a stored notice or recipe')
      assertTaskUserMedia(message)
      continue
    }
    if (message.interrupted || !message.generationTranscript?.rounds.length)
      throw new TaskContextError('unsettled-turn', 'The previous task turn has no complete execution receipt')
    for (const round of message.generationTranscript.rounds) {
      assertTaskRoundProvenance(round, { sessionId: bound.sessionId, taskScope: taskIdentity(state, task.id) })
      if (round.toolInvocations.some(call => 'output' in call.execution && call.execution.output.some(part => part.type !== 'text')))
        throw new TaskContextError('nonportable-receipt', 'This task contains a nonportable tool receipt')
    }
  }
}

async function makeLedger(binding: Binding, state: State, task: Task, selected: Stored[]): Promise<TaskScopedCompact> {
  // Keep old v1 pointers valid for tasks without pins; encode every append/revocation in new pointers.
  const revision = task.exactEvidence?.length ? await textDigest(stableJson([state.incarnation, task.exactEvidence])) : state.incarnation
  const rows = new Map(selected.map(message => [message.id, message]))
  const journal: TaskCompactJournal = {
    projectId: binding.actor,
    sessionId: binding.sessionId,
    generation: JSON.stringify([binding.createdAt, state.incarnation]),
    atRequestBoundary: true,
    tasks: [{ id: task.id, revision }],
    // This is a digest input over the authoritative raw rows; these synthesized entries are never rendered to a provider.
    entries: state.members.flatMap((member, index) => {
      const message = rows.get(member.id)
      return message
        ? [{ seq: index + 1, taskId: task.id, turn: {
            type: 'user' as const,
            id: member.id,
            content: [{ type: 'text' as const, text: evidence(message) }],
          } }]
        : []
    }),
  }
  return new TaskScopedCompact(() => journal, { softLimitBytes: 1, retainRounds: 1 })
}

function getLocks() {
  if (!globalThis.navigator?.locks)
    throw new TaskContextError('locking-unavailable', 'Task working sets require single-writer locking on this device')
  return globalThis.navigator.locks
}

/** The raw sidecar stays in localStorage so other windows receive its storage events. */
function taskStorage() {
  const storage = rawLocalStorage()
  if (!storage)
    throw new TaskContextError('storage-unavailable', 'Local task storage is unavailable')
  return storage
}

/** Opt-in for one private, local Stage session; no write occurs when the experiment is off. */
export function createTaskContexts(ports: Ports) {
  const version = shallowRef(0)
  // This cache only informs the panel; every send reads the durable policy again.
  const visibleMarker = shallowRef<{ sessionId: string, marker?: ChatTaskScopeMarker, unreadable?: boolean }>()
  watch(() => [ports.activeSession(), version.value] as const, ([sessionId], _previous, onCleanup) => {
    if (!sessionId)
      return
    let current = true
    onCleanup(() => {
      current = false
    })
    void readMarker(sessionId).then((marker) => {
      if (current)
        visibleMarker.value = { sessionId, marker }
    }, () => {
      if (current)
        visibleMarker.value = { sessionId, unreadable: true }
    })
  }, { immediate: true })
  // Failure to access optional storage must not veto a normal chat. Once this window has seen
  // an enabled task, a vanished record is different from a feature that was never turned on.
  const seenEnabled = new Set<string>()
  const sync = () => {
    version.value++
  }
  globalThis.window?.addEventListener('storage', sync)
  onScopeDispose(() => globalThis.window?.removeEventListener('storage', sync))

  const visible = computed(() => {
    const session = ports.binding(ports.activeSession())
    void version.value
    const emptyExact = { references: [] as { key: string, active: boolean }[], candidates: [] as { id: string, preview: string }[] }
    const hidden = { available: false, enabled: false, selectedId: undefined, tasks: [], exactEvidence: emptyExact, error: undefined as string | undefined }
    const authority = visibleMarker.value?.sessionId === ports.activeSession() ? visibleMarker.value : undefined
    const paused = { ...hidden, available: Boolean(session), enabled: true, error: 'Task working-set state is unreadable.' }
    if (!session)
      return hidden
    try {
      if (authority?.unreadable)
        return paused
      const { state, readable } = readState(session)
      requireConsistentMarker(session, state, authority?.marker)
      if (!state?.enabled && (!readable || !globalThis.navigator?.locks))
        return hidden
      const selected = state?.tasks.find(task => task.id === state?.selectedId)
      let exactEvidence = emptyExact
      if (state?.enabled && selected && !selected.pending) {
        // A following window can receive storage before it loads this session's messages.
        // The picker remains unavailable until the authoritative history is present.
        try {
          const entries = selected.exactEvidence ?? []
          const used = new Set(entries.flatMap(entry => entry.source ? [entry.source.id] : []))
          exactEvidence = {
            references: [...new Map(entries.map(entry => [entry.key, Boolean(entry.source)]))].map(([key, active]) => ({ key, active })),
            candidates: view(state, selected.id, ports.messages(session.sessionId)).flatMap((message) => {
              const text = used.has(message.id) ? undefined : taskEvidenceText(message)
              return text === undefined ? [] : [{ id: message.id, preview: text.replace(/\s+/g, ' ').slice(0, 100) }]
            }),
          }
        }
        catch {
          // Dispatch still validates all source IDs; never fabricate displayed candidates.
        }
      }
      return { ...hidden, available: true, enabled: Boolean(state?.enabled), selectedId: state?.selectedId, tasks: state?.tasks.map(({ id, label, pending }) => ({ id, label, incomplete: Boolean(pending) })) ?? [], exactEvidence }
    }
    catch {
      return paused
    }
  })

  function binding(sessionId: string) {
    const found = ports.binding(sessionId)
    if (!found)
      throw new TaskContextError('session-unavailable', 'Task working sets require an open, private local chat session')
    return found
  }

  function assertBinding(bound: Binding) {
    const live = binding(bound.sessionId)
    if (key(live) !== key(bound) || live.generation !== bound.generation)
      throw new TaskContextError('session-changed', 'The live task session changed')
  }

  const missingScope = () => new TaskContextError('state-unavailable', 'The stored task working set is unavailable or changed; no task messages were sent.')

  async function readMarker(sessionId: string): Promise<ChatTaskScopeMarker | undefined> {
    try {
      const raw = await ports.readMarker(sessionId)
      return raw == null ? undefined : v.parse(taskScopeMarkerSchema, raw)
    }
    catch {
      throw missingScope()
    }
  }

  function requireConsistentMarker(bound: Binding | undefined, state: State | undefined, marker: ChatTaskScopeMarker | undefined) {
    if (!marker)
      return // An intact pre-marker sidecar is admitted through the legacy validator and then anchored.
    if (!bound || key(bound) !== marker.key
      || (marker.enabled && (!state?.enabled || state.incarnation !== marker.incarnation))
      || (!marker.enabled && state?.enabled)) {
      throw missingScope()
    }
  }

  async function assertMode(sessionId: string, scoped: boolean, message?: string) {
    const marker = await readMarker(sessionId)
    const bound = ports.binding(sessionId)
    const state = bound ? readState(bound).state : undefined
    requireConsistentMarker(bound, state, marker)
    if (Boolean(state?.enabled) !== scoped)
      throw message ? new Error(message) : new TaskContextError('mode-changed', 'Task working sets changed while preparing this send; send again')
  }

  /** Hold task mode off through the request and its active local executors. */
  async function runOrdinary<T extends { done: Promise<unknown> }>(
    sessionId: string,
    start: (onLocalToolStart?: ChatOrchestratorSendOptions['onLocalToolStart']) => T,
    message?: string,
  ): Promise<T> {
    const bound = ports.binding(sessionId)
    if (!bound || !globalThis.navigator?.locks) {
      await assertMode(sessionId, false, message)
      return start()
    }
    const started = Promise.withResolvers<T>()
    void getLocks().request(key(bound), { ifAvailable: true, mode: 'shared' }, async (lease) => {
      if (!lease)
        throw missingScope()
      assertBinding(bound)
      await assertMode(sessionId, false, message)
      assertBinding(bound)
      const idle = Promise.withResolvers<void>()
      let activeExecutors = 0
      let closed = false
      try {
        const request = start(() => {
          if (closed)
            throw new TaskContextError('request-settled', 'The ordinary request has already settled')
          activeExecutors++
          return () => {
            if (--activeExecutors === 0 && closed)
              idle.resolve()
          }
        })
        started.resolve(request)
        await request.done.catch(() => {})
      }
      finally {
        // The caller sees cancellation immediately. Only the mode lease waits for running tools.
        closed = true
        if (activeExecutors > 0)
          await idle.promise
      }
    }).catch(started.reject)
    return await started.promise
  }

  function readState(bound: Binding) {
    const id = key(bound)
    let raw: string | null
    try {
      raw = taskStorage().getItem(id)
    }
    catch (error) {
      if (seenEnabled.has(id))
        throw new TaskContextError('storage-unverifiable', 'Cannot verify the enabled task working set on this device', { cause: error })
      return { raw: null, state: undefined, readable: false }
    }
    if (raw === null && seenEnabled.has(id))
      throw new TaskContextError('state-lost', 'The enabled task working set lost its local state')
    const state = decode(raw)
    if (state?.enabled)
      seenEnabled.add(id)
    else if (state)
      seenEnabled.delete(id)
    return { raw, state, readable: true }
  }

  function save(bound: Binding, state: State) {
    assertBinding(bound)
    const raw = JSON.stringify(state)
    try {
      taskStorage().setItem(key(bound), raw)
      if (state.enabled)
        seenEnabled.add(key(bound))
      else
        seenEnabled.delete(key(bound))
      return raw
    }
    finally {
      // The durable marker may have advanced even if publishing the sidecar failed.
      sync()
    }
  }

  async function alter<T>(sessionId: string, change: (state: State, bound: Binding) => Promise<T> | T, mode?: 'on' | 'off') {
    const bound = binding(sessionId)
    return getLocks().request(key(bound), { ifAvailable: true }, async (lease) => {
      if (!lease)
        throw new TaskContextBusyError('Wait for the task’s active request and tools to settle')
      assertBinding(bound)
      const marker = await readMarker(sessionId)
      assertBinding(bound)
      if (marker && marker.key !== key(bound))
        throw missingScope()
      let existing: State | undefined
      try {
        existing = decode(taskStorage().getItem(key(bound)))
      }
      catch (error) {
        // Only the existing explicit Off confirmation can recover from a damaged sidecar.
        if (mode !== 'off' || !marker)
          throw error
      }
      if (mode !== 'off')
        requireConsistentMarker(bound, existing, marker)
      const state: State = existing ?? {
        version: 1,
        enabled: false,
        incarnation: crypto.randomUUID(),
        selectionEpoch: crypto.randomUUID(),
        tasks: [],
        members: [],
      }
      const result = await change(state, bound)
      assertBinding(bound)
      // Record the owner's choice before publishing the sidecar change. Between the
      // writes a mismatch blocks dispatch; it never widens the provider projection.
      // Other changes also anchor an intact legacy enabled sidecar on first use.
      if (mode || (state.enabled && !marker)) {
        await ports.writeMarker(sessionId, { version: 1, key: key(bound), incarnation: state.incarnation, enabled: state.enabled })
        assertBinding(bound)
      }
      state.selectionEpoch = crypto.randomUUID()
      save(bound, state)
      return result
    })
  }

  function isEnabled(sessionId: string) {
    const bound = ports.binding(sessionId)
    return Boolean(bound && readState(bound).state?.enabled)
  }

  function capture(sessionId: string) {
    const bound = ports.binding(sessionId)
    if (!bound)
      return
    const { raw, state } = readState(bound)
    if (state?.enabled)
      return { bound, raw }
  }

  async function verify(state: State, bound: Binding, task: Task) {
    if (task.pending)
      throw new TaskContextError('turn-unsettled', 'A turn in this task has no settled receipt. Choose another task or turn the experiment off.')
    const rows = view(state, task.id, ports.messages(bound.sessionId))
    validateInputs(rows, bound, state, task)
    const expected = rows.map(evidence)
    // The journal hashes durable records. Only projected records can supply exact provider evidence.
    const projected = ports.projectedMessages ? view(state, task.id, ports.projectedMessages(bound.sessionId)) : rows
    const exact = await resolveTaskEvidence(task.exactEvidence ?? [], projected)
    await (await makeLedger(bound, state, task, rows)).restore(task.id, task.handoff)
    const handoff: { throughSeq: number, revision: string } = JSON.parse(task.handoff)
    const frontier = state.members.findLastIndex(member => member.taskId === task.id) + 1
    if (handoff.throughSeq !== frontier
      || JSON.stringify(view(state, task.id, ports.messages(bound.sessionId)).map(evidence)) !== JSON.stringify(expected)) {
      throw new TaskContextError('journal-changed', 'Task journal changed while validating its handoff')
    }
    assertBinding(bound)
    return { expected, exact, revision: handoff.revision }
  }

  async function checkpoint(state: State, bound: Binding, task: Task) {
    const compact = await makeLedger(bound, state, task, view(state, task.id, ports.messages(bound.sessionId)))
    compact.select(task.id)
    task.handoff = await compact.exportHandoff()
  }

  /** An exclusive lock survives the full send, including any tool actions and durable message writes. */
  async function begin(captured: NonNullable<ReturnType<typeof capture>>, requestedRoute: TaskProviderRoute): Promise<TaskContextRequest> {
    const { bound, raw } = captured
    const pinnedRoute = await routeIdentity(requestedRoute)
    const started = Promise.withResolvers<TaskContextRequest>()
    const released = Promise.withResolvers<void>()
    void getLocks().request(key(bound), { ifAvailable: true }, async (lease) => {
      if (!lease)
        throw new TaskContextError('already-sending', 'Another window is already sending to this task session')
      let expected = raw
      if (taskStorage().getItem(key(bound)) !== expected)
        throw new TaskContextError('task-changed', 'The selected task changed before the queued turn started')
      const state = decode(raw)!
      const task = state.tasks.find(task => task.id === state.selectedId)
      if (!task)
        throw new TaskContextError('no-task-selected', 'Choose a task working set before sending')
      const scopedTask = taskIdentity(state, task.id)
      const pinnedScope = JSON.stringify([pinnedRoute.providerId, pinnedRoute.endpoint, pinnedRoute.model, bound.sessionId, scopedTask, pinnedRoute.tag])
      const marker = await readMarker(bound.sessionId)
      assertBinding(bound)
      requireConsistentMarker(bound, state, marker)
      const verified = await verify(state, bound, task)
      // Migrate only an intact, verified pre-marker task; never invent missing history.
      if (!marker)
        await ports.writeMarker(bound.sessionId, { version: 1, key: key(bound), incarnation: state.incarnation, enabled: true })
      let snapshot = verified.expected
      // The deferred summary owns only this task's epoch and verified prefix, not the live send lock.
      function assertSummaryCurrent() {
        assertBinding(bound)
        const current = readState(bound).state
        if (!current?.enabled || current.incarnation !== state.incarnation || current.selectedId !== task!.id
          || current.selectionEpoch !== state.selectionEpoch) {
          throw new TaskContextError('task-changed', 'Task changed before sending its deferred Compact summary')
        }
        const live = view(current, task!.id, ports.messages(bound.sessionId))
        if (live.length < snapshot.length || snapshot.some((entry, index) => entry !== evidence(live[index]!)))
          throw new TaskContextError('history-changed', 'Task history changed before sending its deferred Compact summary')
      }
      let effectPossible = false
      let requestClosed = false
      let activeExecutors = 0
      // Cancellation can settle request.done before a local executor returns.
      function releaseIfIdle() {
        if (requestClosed && activeExecutors === 0)
          released.resolve()
      }
      function assertCurrent() {
        if (requestClosed)
          throw new TaskContextError('request-settled', 'The task request has already settled')
        assertBinding(bound)
        if (taskStorage().getItem(key(bound)) !== expected)
          throw new TaskContextError('task-changed', 'The selected task changed before dispatch')
        if (JSON.stringify(view(state, task!.id, ports.messages(bound.sessionId)).map(evidence)) !== JSON.stringify(snapshot))
          throw new TaskContextError('history-changed', 'Live task history changed before dispatch')
      }
      async function assertPinnedProvider(route: TaskProviderRoute, scope = pinnedScope) {
        assertCurrent()
        const live = await routeIdentity(route)
        assertCurrent()
        if (scope !== pinnedScope || JSON.stringify(live) !== JSON.stringify(pinnedRoute))
          throw new TaskContextError('route-changed', 'The provider route changed during this send; choose it before starting a new turn')
      }
      assertCurrent()
      started.resolve({
        id: scopedTask,
        reviewRoute: { providerId: pinnedRoute.providerId, model: pinnedRoute.model },
        assertReviewProvider: assertPinnedProvider,
        routeTag: pinnedRoute.tag,
        exactEvidence: taskEvidenceTurn(scopedTask, verified.exact),
        exactReplyKeys: verified.exact.exactReplyKeys,
        exactRevision: verified.revision,
        assertCurrent,
        assertSummaryCurrent,
        async assertSummaryProvider(route) {
          assertSummaryCurrent()
          const live = await routeIdentity(route)
          assertSummaryCurrent()
          if (JSON.stringify(live) !== JSON.stringify(pinnedRoute))
            throw new TaskContextError('route-changed', 'The provider route changed before sending its deferred Compact summary')
        },
        onEffectPossible() {
          effectPossible = true
          activeExecutors++
          return () => {
            activeExecutors--
            releaseIfIdle()
          }
        },
        selectHistory(messages) {
          assertCurrent()
          // Record pointers remain validated against the full original journal above. A selected reply is
          // provided once as exact context; a superseded one is never selected for normal rendering or summarizing.
          return view(state, task.id, messages).filter(message => !verified.exact.consumed.has(message.id))
        },
        async record(message) {
          assertCurrent()
          // Keep partial output visible in raw history, but never treat it as a completed task turn.
          // Only an actual executor entry or an untracked wire tool can leave unresolved effects.
          if (message.role === 'assistant' && message.interrupted && !effectPossible)
            return
          if (state.members.some(row => row.id === message.id) || (message.role === 'assistant' && !task.pending))
            throw new TaskContextError('ambiguous-message', 'Ambiguous identity for a task message')
          state.members.push({ id: message.id, role: message.role, taskId: task.id })
          if (message.role === 'user')
            task.pending = message.id
          else if (!message.interrupted && message.generationTranscript?.rounds.length)
            delete task.pending
          await checkpoint(state, bound, task)
          if (taskStorage().getItem(key(bound)) !== expected)
            throw new TaskContextError('state-changed', 'Task working-set state changed while saving')
          expected = save(bound, state)
          snapshot = view(state, task.id, ports.messages(bound.sessionId)).map(evidence)
        },
        assertProvider: (scope, route) => assertPinnedProvider(route, scope),
        release() {
          try {
            // Tool schemas alone say nothing executed. A local tool that entered execution (including
            // waiting for approval) or an untracked wire tool needs a settled transcript to clear this marker.
            if (!effectPossible && task.pending) {
              assertCurrent()
              delete task.pending
              save(bound, state)
            }
          }
          catch (error) {
            // Failure leaves the previous durable marker, so a later send cannot assume completion.
            console.warn('[chat] Could not clear an interrupted text-only task marker', error)
          }
          finally {
            requestClosed = true
            releaseIfIdle()
          }
        },
      })
      await released.promise
    }).catch(started.reject)
    return started.promise
  }

  return {
    state: visible,
    isEnabled,
    capture,
    begin,
    assertMode,
    runOrdinary,
    enable: (sessionId: string) => alter(sessionId, (state) => { state.enabled = true }, 'on'),
    disable: (sessionId: string) => alter(sessionId, (state) => { state.enabled = false }, 'off'),
    create: (sessionId: string, label: string) => alter(sessionId, async (state, bound) => {
      const name = label.trim()
      if (!state.enabled || !name || name.length > 80 || state.tasks.length >= 32)
        throw new Error('Enable task working sets and enter a short name (up to 32 tasks)')
      const task = { id: crypto.randomUUID(), label: name, handoff: '' }
      await checkpoint(state, bound, task)
      state.tasks.push(task)
      state.selectedId = task.id
      return task.id
    }),
    pinEvidence: (sessionId: string, label: string, sourceId: string) => alter(sessionId, async (state, bound) => {
      const task = state.tasks.find(task => task.id === state.selectedId)
      if (!state.enabled || !task)
        throw new Error('Choose a task working set before retaining an exact reference')
      await verify(state, bound, task)
      const rows = view(state, task.id, ports.messages(sessionId))
      const text = taskEvidenceText(rows.find(message => message.id === sourceId))
      if (text === undefined)
        throw new Error('Select a short, completed text-only reply from this task')
      const next = [...(task.exactEvidence ?? []), { key: taskEvidenceKey(label), source: { id: sourceId, sha256: await textDigest(text) } }]
      await resolveTaskEvidence(next, rows)
      task.exactEvidence = next
      await checkpoint(state, bound, task)
    }),
    revokeEvidence: (sessionId: string, label: string) => alter(sessionId, async (state, bound) => {
      const task = state.tasks.find(task => task.id === state.selectedId)
      if (!state.enabled || !task)
        throw new Error('Choose a task working set before revoking an exact reference')
      await verify(state, bound, task)
      const next = [...(task.exactEvidence ?? []), { key: taskEvidenceKey(label), source: null }]
      await resolveTaskEvidence(next, view(state, task.id, ports.messages(sessionId)))
      task.exactEvidence = next
      await checkpoint(state, bound, task)
    }),
    select: (sessionId: string, taskId: string) => alter(sessionId, async (state, bound) => {
      const task = state.tasks.find(task => task.id === taskId)
      if (!state.enabled || !task)
        throw new Error('Unknown task working set')
      await verify(state, bound, task)
      state.selectedId = taskId
    }),
  }
}
