import type { ElectronMcpCallToolPayload, ElectronMcpCallToolResult } from '../../../../shared/eventa'

import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { StratifiedReplayBuffer } from '@proj-airi/computer-use-mcp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { chatReceipt, ChatTools, runChatStep } from './chat'
import { evaluateGeneralCompletion } from './completion-verifier'
import { EVIDENCE_ENTRY_MAX_BYTES, EVIDENCE_VAULT_MAX_ENTRIES, EvidenceVault } from './evidence-vault'
import { markDirectoryListing } from './inventory'
import { OperationalLibrary } from './library'

const observation = { structuredContent: { status: 'ok' } }
const input: ElectronMcpCallToolPayload = { name: 'airi-terminal::computer_observe', requestId: 'first' }

function action(id: string, proof = id) {
  return {
    structuredContent: {
      modelDecision: { kind: 'model_decision', toolName: 'computer_act', decisionId: 'choice' },
      authorization: { kind: 'authorization', status: 'granted' },
      execution: { kind: 'execution', status: 'delivered', dispatch: 'accepted', executionId: id, doNotReplay: false },
      businessVerification: { kind: 'business_verification', status: 'verified', executionId: proof, evidenceRef: 'fixture' },
    },
  }
}

describe('chat tool receipts', () => {
  let root: string
  let replay: StratifiedReplayBuffer
  let tools: ChatTools
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'chat-tools-'))
    replay = new StratifiedReplayBuffer({ journalPath: join(root, 'replay.jsonl') })
    tools = new ChatTools(root, async items => items.join('\n'), replay)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('checks each registered directory independently even when two listings match', async () => {
    const session = tools.forSession('inventory')
    const targets = ['a', 'b'].map(name => join(root, name))
    for (const path of targets) {
      mkdirSync(path)
      writeFileSync(join(path, 'one.ts'), '')
    }
    session.beginInventory('first', targets)
    const read = async (directory: string, stdout: string) => {
      const result = { structuredContent: { status: 'executed' } }
      markDirectoryListing(result, directory, stdout)
      return session.call('terminal_exec', { ...input, arguments: { cwd: directory, command: 'Get-ChildItem -Name' } }, async () => result)
    }
    await session.call('terminal_exec', { ...input, arguments: { cwd: targets[0], command: 'Get-ChildItem -Name' } }, async () => ({
      structuredContent: { status: 'executed', observationDigest: 'forged' },
    }))
    expect(await session.checkInventory('first')).toMatchObject({ status: 'incomplete', remaining: 2 })
    const first = await read(targets[0], 'one.ts\r\n')
    await read(targets[0], 'one.ts\r\n')
    expect(await session.checkInventory('first')).toMatchObject({ status: 'incomplete', remaining: 1 })
    const second = await read(targets[1], 'one.ts\r\n')
    expect(first.decisionEvidence?.digest).not.toEqual(second.decisionEvidence?.digest)
    expect(await session.checkInventory('first')).toMatchObject({ status: 'verified' })
    writeFileSync(join(targets[0], 'two.ts'), '')
    expect(await session.checkInventory('first')).toMatchObject({ outstanding: [{ index: 0, reason: 'changed' }] })
    await read(targets[0], 'two.ts\none.ts')
    expect(await session.checkInventory('first')).toMatchObject({ status: 'verified' })
    rmSync(join(targets[1], 'one.ts'))
    await read(targets[1], '')
    expect(await session.checkInventory('first')).toMatchObject({ status: 'verified' })
    rmSync(targets[1], { recursive: true })
    expect(await session.checkInventory('first')).toMatchObject({ outstanding: [{ index: 1, reason: 'unavailable' }] })
    const inFlight = session.checkInventory('first')
    session.activate('new')
    expect(await inFlight).toMatchObject({ status: 'blocked' })
    expect(await session.checkInventory('first')).toMatchObject({ status: 'blocked' })
  })

  it('keeps inventory calls within scope and refuses to finish over pending operations', async () => {
    const session = tools.forSession('inventory')
    session.beginInventory('first', [root])
    const dispatch = vi.fn(async () => observation)
    for (const args of [
      { cwd: join(root, 'other'), command: 'Get-ChildItem -Name' },
      { cwd: root, command: 'Get-ChildItem -Name; Set-Content file value' },
    ]) {
      expect(await session.call('terminal_exec', { ...input, arguments: args }, dispatch))
        .toMatchObject({ dispatchOutcome: 'failed_before_dispatch', decisionEvidence: { blocker: 'outside_inventory' } })
    }
    expect(dispatch).not.toHaveBeenCalled()
    session.store.beginPendingOperation({ targetId: session.session, snapshotId: 'old', expectedVersion: 0, waitFor: 'dispatch' })
    expect(await session.checkInventory('first')).toMatchObject({ status: 'blocked' })
  })

  it('does not turn delivery, unrelated IDs, window checks or rejected commands into success', () => {
    const delivered = action('a')
    delivered.structuredContent.businessVerification.status = 'not_run'
    expect(chatReceipt('computer_act', delivered).outcome).toBe('unknown')
    expect(chatReceipt('computer_act', action('a', 'b')).outcome).toBe('unknown')
    expect(chatReceipt('computer_act', { ...action('a'), isError: true }).outcome).toBe('unknown')
    const unbound = action('a')
    Object.assign(unbound.structuredContent.businessVerification, { executionLink: 'caller_supplied' })
    expect(chatReceipt('computer_act', unbound).outcome).toBe('unknown')
    const window = action('a')
    Object.assign(window.structuredContent.businessVerification, { evidenceScope: 'window_state' })
    expect(chatReceipt('computer_act', window).outcome).toBe('unknown')
    expect(chatReceipt('terminal_exec', { structuredContent: { executorInvoked: false } }).dispatch).toBe('not_sent')
    expect(chatReceipt('computer_act', { isError: true, structuredContent: { status: 'invalid_params', error: 'scroll only accepts deltaY' } })).toMatchObject({ dispatch: 'not_sent', outcome: 'not_attempted', reasonCode: 'invalid_params' })
    expect(chatReceipt('computer_act', { isError: true, structuredContent: { status: 'denied', reason: 'policy denied' } })).toMatchObject({ dispatch: 'not_sent', outcome: 'not_attempted', reasonCode: 'approval_not_granted' })
  })

  it('does not lock the session on pre-dispatch grounding failures, but still locks post-dispatch failures', async () => {
    const session = tools.forSession('grounding-lock')

    // Path A: approval-prep denial with not_started execution contract
    const deniedPreDispatch: ElectronMcpCallToolResult = {
      isError: true,
      structuredContent: {
        status: 'denied',
        modelDecision: { kind: 'model_decision', toolName: 'computer_act', decisionId: 'd1' },
        authorization: { kind: 'authorization', status: 'denied', source: 'policy' },
        execution: { kind: 'execution', status: 'not_started', dispatch: 'not_started', executionId: 'e1', doNotReplay: false },
        businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
      },
    }
    await session.call('computer_act', input, async () => deniedPreDispatch)
    expect(session.store.getActivePending()).toBeUndefined()

    // Path B: execution-phase pre-reserveOperation failure with noNewDispatch: true
    const failedPreDispatch: ElectronMcpCallToolResult = {
      isError: true,
      structuredContent: {
        status: 'failed',
        noNewDispatch: true,
        modelDecision: { kind: 'model_decision', toolName: 'computer_act', decisionId: 'd2' },
        authorization: { kind: 'authorization', status: 'not_required', source: 'policy' },
        execution: { kind: 'execution', status: 'failed', dispatch: 'not_started', executionId: 'e2', doNotReplay: false },
        businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e2' },
      },
    }
    await session.call('computer_act', input, async () => failedPreDispatch)
    expect(session.store.getActivePending()).toBeUndefined()

    // Next computer_act call must proceed normally (not blocked by pending_write_lock)
    const followUp = vi.fn(async () => action('e3'))
    const okResult = await session.call('computer_act', input, followUp)
    expect(followUp).toHaveBeenCalledOnce()
    expect(okResult.structuredContent?.hostReceipt).toMatchObject({ outcome: 'verified', executionId: 'e3' })

    // Safety invariant: post-dispatch unknown failure MUST hold the pending_write_lock
    const failedPostDispatch: ElectronMcpCallToolResult = {
      isError: true,
      structuredContent: {
        status: 'failed',
        modelDecision: { kind: 'model_decision', toolName: 'computer_act', decisionId: 'd4' },
        authorization: { kind: 'authorization', status: 'not_required', source: 'policy' },
        execution: { kind: 'execution', status: 'unknown', dispatch: 'unknown', executionId: 'e4', doNotReplay: true },
        businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e4' },
      },
    }
    await session.call('computer_act', input, async () => failedPostDispatch)
    expect(session.store.getActivePending()).toMatchObject({ executionId: 'e4' })
    const blockedRetry = vi.fn(async () => action('e5'))
    const blocked = await session.call('computer_act', input, blockedRetry)
    expect(blocked.isError).toBe(true)
    expect(blockedRetry).not.toHaveBeenCalled()
  })

  it('records the matched receipt without storing arguments, model text or raw observations', async () => {
    const session = tools.forSession('one')
    const secret = 'fixture-argument'
    const result = { ...action('one'), content: [{ type: 'text', text: secret }] }
    const response = await session.call('computer_act', { ...input, arguments: { body: secret } }, async () => result)
    expect(response).toBe(result)
    expect(response.structuredContent?.hostReceipt).toMatchObject({ outcome: 'verified', executionId: 'one' })
    expect(replay.getAllEntries()).toMatchObject([{ verified: true, record: { receipt: { executionId: 'one' } } }])
    expect(readFileSync(join(root, 'replay.jsonl'), 'utf8')).not.toContain(secret)
    expect(readFileSync(join(root, 'sessions', `${session.session}.jsonl`), 'utf8')).not.toContain(secret)
  })

  it('only releases an unknown action for an independently verified matching execution', async () => {
    const session = tools.forSession('one')
    await session.call('computer_act', input, async () => ({ ...action('a'), dispatchOutcome: 'outcome_unknown' }))
    const verify = async (id: string, ref: string) => {
      const check = action(id)
      check.structuredContent.modelDecision.toolName = 'computer_verify'
      check.structuredContent.businessVerification.evidenceRef = ref
      await session.call('computer_verify', input, async () => check)
    }
    await verify('b', 'independent')
    await verify('a', '')
    expect(replay.getAllEntries().some(entry => entry.verified)).toBe(false)
    expect(session.store.getActivePending()).toMatchObject({ executionId: 'a' })
    await verify('a', 'independent')
    expect(session.store.getActivePending()).toBeUndefined()
  })

  it('reports stable receipt facts without credit for stale reads, screenshots or delivery', async () => {
    const session = tools.forSession('one')
    const verify = (observed: unknown) => session.call('computer_verify', input, async () => ({
      structuredContent: { evidenceScope: 'window_state', check: 'foreground_app', observed },
    }))
    const first = await verify('Editor')
    expect(first.decisionEvidence?.digest).toBeTruthy()
    expect((await verify('Editor')).decisionEvidence).toEqual(first.decisionEvidence)
    expect((await verify('Browser')).decisionEvidence).not.toEqual(first.decisionEvidence)
    expect((await verify({ capturedAt: 'new' })).decisionEvidence?.digest).toBeUndefined()
    const delivered = action('new')
    delivered.structuredContent.businessVerification.status = 'not_run'
    expect((await session.call('computer_act', input, async () => delivered)).decisionEvidence?.digest).toBeUndefined()
    const old = Promise.withResolvers<ElectronMcpCallToolResult>()
    const delayed = session.call('computer_observe', input, () => old.promise)
    session.activate('next')
    old.resolve({ decisionEvidence: { digest: 'old' } })
    expect((await delayed).decisionEvidence?.digest).toBeUndefined()
  })

  it('blocks a race and a lost reply, but allows observation and a different session', async () => {
    const session = tools.forSession('one')
    const pending = Promise.withResolvers<ElectronMcpCallToolResult>()
    const first = session.call('computer_act', input, () => pending.promise)
    const retry = vi.fn(async () => action('retry'))
    const restarted = new ChatTools(root, async () => '', replay).forSession('one')
    expect((await restarted.call('computer_act', input, retry)).isError).toBe(true)
    expect((await session.call('computer_act', input, retry)).isError).toBe(true)
    pending.reject(new Error('connection lost'))
    expect((await first).dispatchOutcome).toBe('outcome_unknown')
    await session.call('computer_observe', input, async () => observation)
    expect((await session.call('terminal_exec', input, retry)).isError).toBe(true)
    expect(retry).not.toHaveBeenCalled()
    await tools.forSession('two').call('computer_act', input, retry)
    expect(retry).toHaveBeenCalledOnce()
  })

  it('settles a manual Terminal approval once and never upgrades a process exit to business success', async () => {
    const session = tools.forSession('one')
    let finish!: (result: ElectronMcpCallToolResult) => void
    await session.call('terminal_exec', input, async (settle) => {
      finish = settle
      return { structuredContent: { status: 'approval_required', approval: 'manual' } }
    })
    expect(replay.getAllEntries()).toHaveLength(0)
    expect(session.store.getActivePending()).toBeDefined()
    finish({ structuredContent: { status: 'executed' } })
    finish({ structuredContent: { status: 'unknown' } })
    expect(session.store.getActivePending()).toBeUndefined()
    expect(replay.getAllEntries()).toMatchObject([{ verified: false, record: { path: 'chat', receipt: { dispatch: 'sent', outcome: 'unknown' } } }])
    const restored = new ChatTools(root, async () => '', replay).forSession('one')
    expect(restored.store.getActivePending()).toBeUndefined()
  })

  it('recovers with a single read without asking a provider or releasing the lock', async () => {
    const session = tools.forSession('one')
    await session.call('computer_act', input, async () => ({ dispatchOutcome: 'outcome_unknown' }))
    const payload = { requestId: 'second', systemPrompt: '', userPrompt: '', candidates: [
      { key: 'X', label: 'Write', actionKind: 'mutate' as const, toolName: 'computer_act' },
      { key: 'Y', label: 'Read', actionKind: 'observe' as const, toolName: 'computer_verify' },
    ] }
    const provider = { kind: 'closed-api' as const, propose: vi.fn() }
    const call = vi.fn(async () => observation)
    expect(await runChatStep(session, payload, provider, call)).toMatchObject({ hostHandling: 'deterministic_recovery', candidateKey: 'Y' })
    payload.candidates.pop()
    expect(await runChatStep(session, payload, provider, call)).toMatchObject({ dispatched: false, reason: 'pending_write_locked' })
    expect(call).toHaveBeenCalledOnce()
    expect(provider.propose).not.toHaveBeenCalled()
  })

  it('uses only prior compact evidence from this request and evicts it on correction', async () => {
    const session = tools.forSession('one')
    const observe = async () => ({ structuredContent: { status: 'ok' } })
    for (let i = 0; i < 4; i++)
      await session.call('computer_observe', { ...input, attribution: { sessionId: 'one', toolCallId: String(i) } }, observe)
    await session.compact.flushForTest()
    const next = await session.call('computer_observe', input, observe)
    expect(next.structuredContent).toHaveProperty('priorToolSummary')
    const corrected = await session.call('computer_observe', { ...input, requestId: 'second' }, observe)
    expect(corrected.structuredContent).not.toHaveProperty('priorToolSummary')
    const propose = vi.fn().mockResolvedValue({ path: 'closed-api', candidateKey: 'Z', raw: 'Z', adapterActive: false, latencyMs: 0 })
    await runChatStep(session, { requestId: 'third', systemPrompt: '', userPrompt: '', candidates: [{ key: 'Z', label: 'Clarify', actionKind: 'clarify' }] }, { kind: 'closed-api', propose }, vi.fn())
    expect(propose.mock.calls[0][0]).toMatchObject({ evidence: [], appliedSummary: undefined })
    expect(tools.forSession('other').store.getEffectiveEvidence()).toHaveLength(0)
  })

  it('drops stale proposals and never treats a mutation as a read', async () => {
    const session = tools.forSession('one')
    const payload = { requestId: 'first', systemPrompt: '', userPrompt: '', candidates: [{ key: 'X', label: 'Read', actionKind: 'observe' as const, toolName: 'computer_observe' }] }
    const propose = vi.fn(async () => {
      await session.call('computer_observe', input, async () => observation)
      return { path: 'closed-api' as const, candidateKey: 'X', raw: 'X', adapterActive: false, latencyMs: 0 }
    })
    const call = vi.fn(async () => observation)
    const provider = { kind: 'closed-api' as const, propose }
    expect((await runChatStep(session, payload, provider, call)).dispatched).toBe(false)
    payload.candidates[0].toolName = 'computer_act'
    await expect(runChatStep(session, payload, provider, call)).rejects.toThrow('Unsupported')
    expect(propose).toHaveBeenCalledOnce()
    expect(call).not.toHaveBeenCalled()
  })

  it('decouples cross-turn taskId from per-turn requestId and isolates userStance from evidence', async () => {
    const session = tools.forSession('decouple')
    session.activate('task-alpha', 'req-1')
    expect(session.store.getScope().task).toBe('task-alpha')
    expect(session.getTaskId()).toBe('task-alpha')
    expect(session.store.getHistory().intents.at(-1)).toMatchObject({ taskId: 'task-alpha', requestId: 'req-1' })

    session.activate('task-alpha', 'req-2')
    expect(session.store.getScope().task).toBe('task-alpha')
    expect(session.store.getHistory().intents.at(-1)).toMatchObject({ taskId: 'task-alpha', requestId: 'req-2' })

    // Legacy single-arg call must NOT overwrite scope.task with requestId.
    const legacy = tools.forSession('legacy-single-arg')
    legacy.activate('req-only-999')
    expect(legacy.store.getScope().task).toBe('tools')
    expect(legacy.store.getHistory().intents.at(-1)?.requestId).toBe('req-only-999')

    // userStance must stay isolated from factual worldKnowledge / evidence.
    const evidenceBefore = session.store.getEffectiveEvidence().length
    session.recordUserStance({ claim: 'I am sure it already saved', tone: 'positive', explicitOverride: false })
    expect(session.store.getEffectiveEvidence()).toHaveLength(evidenceBefore)
    expect(session.store.getUserStance()).toEqual({ claim: 'I am sure it already saved', tone: 'positive', explicitOverride: false })
  })

  it('routes open-local through proposeToolCall when freeToolCallingMode is true and falls back when false', async () => {
    const session = tools.forSession('free-tools')
    const proposeToolCall = vi.fn(async (
      _messages: Array<{ role: 'system' | 'user' | 'assistant', content: string }>,
      _tools?: unknown[],
      _maxNewTokens?: number,
      _signal?: AbortSignal,
      _options?: { purpose?: string, enablePrefAdapter?: boolean },
    ) => ({
      text: '<tool_call>\n{"name":"computer_observe","arguments":{}}\n</tool_call>',
      toolCalls: [{ name: 'computer_observe', arguments: {} }],
      adapterActive: false,
      prefAdapterActive: false,
      hooksActive: 0,
    }))
    const propose = vi.fn(async () => ({
      path: 'open-local' as const,
      candidateKey: 'obs_key',
      raw: 'obs_key',
      adapterActive: false,
      latencyMs: 1,
    }))
    const provider = {
      kind: 'open-local' as const,
      propose,
      proposeToolCall,
    }
    const payload = {
      requestId: 'req-free-1',
      taskId: 'task-free',
      systemPrompt: 'Choose a tool.',
      userPrompt: 'Check state.',
      userStance: { claim: 'looks done', tone: 'positive' as const },
      candidates: [{ key: 'obs_key', label: 'Observe screen', actionKind: 'observe' as const, toolName: 'computer_observe' }],
    }
    const call = vi.fn<Parameters<typeof runChatStep>[3]>(async (tool, proposal) =>
      session.call(
        tool.name.split('::')[1] ?? 'computer_observe',
        { ...tool, requestId: payload.requestId },
        async () => observation,
        proposal,
      ),
    )

    const freeRes = await runChatStep(session, payload, provider, call, undefined, { freeToolCallingMode: true })
    expect(freeRes.ok).toBe(true)
    expect(freeRes.candidateKey).toBe('obs_key')
    expect(proposeToolCall).toHaveBeenCalledTimes(1)
    expect(propose).not.toHaveBeenCalled()
    expect(proposeToolCall.mock.calls[0][4]).toMatchObject({ purpose: 'action_selection', enablePrefAdapter: false })
    expect(session.store.getEffectiveEvidence().every(e => !e.fact.includes('looks done'))).toBe(true)

    const fallbackRes = await runChatStep(session, { ...payload, requestId: 'req-free-2' }, provider, call, undefined, { freeToolCallingMode: false })
    expect(fallbackRes.ok).toBe(true)
    expect(propose).toHaveBeenCalledTimes(1)
    expect(proposeToolCall).toHaveBeenCalledTimes(1)

    // Unverified chat observations must carry non-verified origin and stay excluded from strict replay pool.
    expect(replay.getAllEntries().every(e => !e.verified)).toBe(true)
    expect(replay.getAllEntries().some(e => e.record.origin === 'local_first_pass')).toBe(true)
    expect(replay.exportContinualBatch({ currentWindowId: session.session, currentItems: replay.getWindowRecords(session.session), replayRatio: 0.5 }).currentItems).toHaveLength(0)
  })

  it('disambiguates multiple candidates sharing the same toolName in freeToolCallingMode', async () => {
    const session = tools.forSession('multi-same-tool')
    const seenTools: Array<Array<{ function: { name: string } }>> = []
    let nextResponse = {
      text: '',
      toolCalls: [{ name: 'terminal_exec__cmd_b', arguments: {} }],
      adapterActive: false,
      prefAdapterActive: false,
      hooksActive: 0,
    }
    const provider = {
      kind: 'open-local' as const,
      propose: vi.fn(),
      proposeToolCall: vi.fn(async (_messages: unknown, toolDefs?: Array<{ function: { name: string } }>) => {
        seenTools.push(toolDefs ?? [])
        return nextResponse
      }),
    }
    const call = vi.fn<Parameters<typeof runChatStep>[3]>(async () => ({ structuredContent: { status: 'executed' } }))
    const payload = {
      requestId: 'req-multi-1',
      taskId: 'task-multi',
      systemPrompt: 'Pick a command.',
      userPrompt: 'Run second command.',
      candidates: [
        { key: 'cmd_a', label: 'Run A', actionKind: 'mutate' as const, toolName: 'terminal_exec', args: { command: 'echo a' } },
        { key: 'cmd_b', label: 'Run B', actionKind: 'mutate' as const, toolName: 'terminal_exec', args: { command: 'echo b' } },
      ],
    }

    const resEncoded = await runChatStep(session, payload, provider, call, undefined, { freeToolCallingMode: true })
    expect(seenTools[0].map(t => t.function.name)).toEqual(['terminal_exec__cmd_a', 'terminal_exec__cmd_b'])
    expect(resEncoded.ok).toBe(true)
    expect(resEncoded.candidateKey).toBe('cmd_b')
    expect(call.mock.calls[0][0].arguments).toEqual({ command: 'echo b' })

    nextResponse = {
      text: '',
      toolCalls: [{ name: 'terminal_exec', arguments: { candidateKey: 'cmd_b' } }],
      adapterActive: false,
      prefAdapterActive: false,
      hooksActive: 0,
    }
    const resArgKey = await runChatStep(session, { ...payload, requestId: 'req-multi-2' }, provider, call, undefined, { freeToolCallingMode: true })
    expect(resArgKey.ok).toBe(true)
    expect(resArgKey.candidateKey).toBe('cmd_b')
    expect(call).toHaveBeenCalledTimes(2)

    nextResponse = {
      text: '',
      toolCalls: [{ name: 'terminal_exec', arguments: {} }],
      adapterActive: false,
      prefAdapterActive: false,
      hooksActive: 0,
    }
    const resAmbiguous = await runChatStep(session, { ...payload, requestId: 'req-multi-3' }, provider, call, undefined, { freeToolCallingMode: true })
    expect(resAmbiguous).toMatchObject({ ok: false, dispatched: false, reason: 'ambiguous_tool_call' })
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('preserves prefix and appliedSummary across requestId changes within the same taskId, and evicts on new taskId', async () => {
    const session = tools.forSession('cross-turn-task')
    const observe = async () => ({ structuredContent: { status: 'ok' } })
    session.activate('task-cross', 'req-1')
    for (let i = 0; i < 4; i++)
      await session.call('computer_observe', { name: 'airi-terminal::computer_observe', requestId: 'req-1', attribution: { sessionId: 'cross-turn-task', toolCallId: `t-${i}` } }, observe)
    await session.compact.flushForTest()
    const intentBefore = session.store.getRevision().intent

    session.activate('task-cross', 'req-2')
    expect(session.store.getRevision().intent).toBe(intentBefore)
    const nextTurn = await session.call('computer_observe', { name: 'airi-terminal::computer_observe', requestId: 'req-2', attribution: { sessionId: 'cross-turn-task', toolCallId: 't-next' } }, observe)
    expect(nextTurn.structuredContent).toHaveProperty('priorToolSummary')

    session.activate('task-other', 'req-3')
    expect(session.store.getRevision().intent).toBe(intentBefore + 1)
    const newTask = await session.call('computer_observe', { name: 'airi-terminal::computer_observe', requestId: 'req-3', attribution: { sessionId: 'cross-turn-task', toolCallId: 't-other' } }, observe)
    expect(newTask.structuredContent).not.toHaveProperty('priorToolSummary')
  })

  it('revokes preference revision and evicts summaries across all sessions via revokePreferenceAll', async () => {
    const sessionA = tools.forSession('session-a')
    const sessionB = tools.forSession('session-b')
    for (const s of [sessionA, sessionB]) {
      s.activate('task-p', 'req-p')
      s.compact.schedule({
        scope: s.store.getScope(),
        intentRevision: s.store.getRevision().intent,
        preferenceRevision: 0,
        prefixItems: ['x', 'y'],
        coveredThroughSeq: 1,
      })
      await s.compact.flushForTest()
    }
    expect(tools.current).toBe(sessionB)
    const maxRev = tools.revokePreferenceAll('global_revoke')
    expect(maxRev).toBe(1)
    for (const s of [sessionA, sessionB]) {
      expect(s.store.getRevision().preference).toBe(1)
      expect(s.compact.getAppliedSummary({
        scope: s.store.getScope(),
        intentRevision: s.store.getRevision().intent,
        preferenceRevision: 0,
      })).toBeUndefined()
    }
  })

  it('persists redacted tool outputs in EvidenceVault with 16KB and 100-entry caps', () => {
    const vault = new EvidenceVault(root, 'vault-hash')
    const token = 'sk-1234567890abcdefghij'
    const id1 = vault.append({
      tool: 'terminal_exec',
      argsSummary: JSON.stringify({ apiKey: token }),
      resultText: `Authorization: Bearer ${token}\nhello world`,
      outcome: 'unknown',
      reasonCode: 'process_finished_without_business_proof',
    })
    expect(id1).toBe('ev-1')
    const read1 = vault.read(id1, 0, 200)
    expect(read1.ok).toBe(true)
    expect(read1.entry?.redactedContent).not.toContain(token)
    expect(read1.entry?.redactedContent).toContain('[REDACTED]')
    expect(read1.entry?.truncated).toBe(false)

    // Offset / maxChars slicing
    const sliced = vault.read(id1, 0, 10)
    expect(sliced.entry?.redactedContent).toHaveLength(10)
    expect(sliced.entry?.truncated).toBe(true)
    expect(vault.read('ev-999')).toEqual({ ok: false, error: 'evidence_not_found' })

    // 16 KB cap per entry
    const idBig = vault.append({
      tool: 'terminal_exec',
      resultText: 'x'.repeat(EVIDENCE_ENTRY_MAX_BYTES + 2048),
      outcome: 'unknown',
      reasonCode: 'ok',
    })
    const big = vault.read(idBig, 0, EVIDENCE_ENTRY_MAX_BYTES + 5000)
    expect(big.entry?.truncated).toBe(true)
    expect(Buffer.byteLength(big.entry?.redactedContent ?? '', 'utf8')).toBeLessThanOrEqual(EVIDENCE_ENTRY_MAX_BYTES)

    // Ring cap at 100 entries + reload persistence
    for (let i = 0; i < EVIDENCE_VAULT_MAX_ENTRIES; i++) {
      vault.append({ tool: 'computer_observe', resultText: `entry-${i}`, outcome: 'unknown', reasonCode: 'ok' })
    }
    expect(vault.size()).toBe(EVIDENCE_VAULT_MAX_ENTRIES)
    const reloaded = new EvidenceVault(root, 'vault-hash')
    expect(reloaded.size()).toBe(EVIDENCE_VAULT_MAX_ENTRIES)
    expect(reloaded.read('ev-1').ok).toBe(false)
    expect(reloaded.read(`ev-${EVIDENCE_VAULT_MAX_ENTRIES + 2}`).ok).toBe(true)
  })

  it('tracks structured task state, user corrections, rich compact lines, and evidence ids', async () => {
    const seenPrefix: string[][] = []
    const localTools = new ChatTools(root, async (items) => {
      seenPrefix.push([...items])
      return items.join('\n')
    }, replay)
    const session = localTools.forSession('structured')
    session.activate('task-s', 'req-s1')

    expect(session.recordUserTurn('   ')).toEqual({ ok: true, kind: 'none' })
    expect(session.recordUserTurn('Save report to disk')).toEqual({ ok: true, kind: 'goal' })
    expect(session.recordUserTurn('Please check status')).toEqual({ ok: true, kind: 'none' })
    expect(session.recordUserTurn('Actually verify first, then write')).toEqual({ ok: true, kind: 'correction' })
    expect(session.recordUserTurn('Actually check logs instead')).toEqual({ ok: true, kind: 'correction' })

    const secret = 'sk-abcdefghijklmnopqrstuvwxyz'
    const obsRes = await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-s1',
      attribution: { sessionId: 'structured', toolCallId: 'c1' },
    }, async () => ({
      content: [{ type: 'text', text: `screen ok token=${secret}` }],
      structuredContent: { status: 'ok', observed: 'Editor ready' },
    }))
    expect(obsRes.structuredContent?.evidenceId).toBe('ev-1')
    expect(session.readEvidence('ev-1').entry?.redactedContent).not.toContain(secret)

    for (let i = 0; i < 3; i++) {
      await session.call('computer_verify', {
        name: 'airi-terminal::computer_verify',
        requestId: 'req-s1',
        attribution: { sessionId: 'structured', toolCallId: `v-${i}` },
      }, async () => ({
        isError: i === 2,
        structuredContent: i === 2
          ? { status: 'failed', error: 'timeout checking window' }
          : { evidenceScope: 'window_state', check: 'foreground_app', observed: 'Editor' },
      }))
    }
    await session.compact.flushForTest()

    const { taskState, formattedSummary } = session.getTaskState()
    expect(taskState.goal).toBe('Save report to disk')
    expect(taskState.userCorrections).toHaveLength(2)
    expect(taskState.completedFindings.some(f => f.evidenceId === 'ev-1' && f.summary.includes('Editor ready'))).toBe(true)
    expect(taskState.failedAttempts.some(f => f.evidenceId === 'ev-4' && f.errorSummary.includes('timeout'))).toBe(true)
    expect(formattedSummary).toContain('Save report to disk')
    expect(seenPrefix[0]?.[0]).toContain('[ev-1] computer_observe')
    expect(seenPrefix[0]?.[3]).toContain('[ev-4] computer_verify FAIL')
  })

  it('evaluates general completion conservatively without fabricating verified status', async () => {
    const session = tools.forSession('completion-check')
    session.activate('task-c', 'req-c1')

    // No mutations and no pending obligations -> pass
    expect(await session.checkCompletion('req-c1')).toEqual({ status: 'pass' })

    // Mutating terminal command with no follow-up verification -> incomplete once, then pass
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-c1',
      arguments: { command: 'Set-Content a.txt hello' },
    }, async () => ({ structuredContent: { status: 'executed' } }))
    expect((await session.checkCompletion('req-c1')).status).toBe('incomplete')
    expect(await session.checkCompletion('req-c1')).toEqual({ status: 'pass' })

    // New request with mutation followed by read-only verification -> pass immediately
    session.activate('task-c', 'req-c2')
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-c2',
      arguments: { command: 'Set-Content b.txt world' },
    }, async () => ({ structuredContent: { status: 'executed' } }))
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-c2',
      arguments: { command: 'Get-Content b.txt' },
    }, async () => ({ structuredContent: { status: 'executed', stdout: 'world' } }))
    expect(await session.checkCompletion('req-c2')).toEqual({ status: 'pass' })

    // Pending obligation nudges up to cap 2
    session.store.addTaskObligation({ id: 'ob-1', kind: 'verify', description: 'Check saved file' })
    expect(await session.checkCompletion('req-c2')).toMatchObject({ status: 'incomplete', remaining: 1 })
    expect(await session.checkCompletion('req-c2')).toMatchObject({ status: 'incomplete', remaining: 1 })
    expect(await session.checkCompletion('req-c2')).toEqual({ status: 'pass' })

    // Active pending operation -> blocked
    session.store.beginPendingOperation({ targetId: session.session, snapshotId: 'lock', expectedVersion: 0, waitFor: 'dispatch' })
    expect((await session.checkCompletion('req-c2')).status).toBe('blocked')

    // Inventory check takes precedence when passed directly
    const inv = { status: 'verified' as const, outstanding: [], text: 'ok' }
    expect(evaluateGeneralCompletion({
      inventoryCheck: inv,
      taskState: session.store.getTaskState(),
      turnMutations: 5,
      turnVerificationsAfterLastMutation: 0,
      nudgesIssued: 0,
    })).toBe(inv)
  })

  it('passes pure-chat checkCompletion without prior activate and keeps inventory/pending strict', async () => {
    // Pure chat turn with zero prior activate / tool calls
    const pureChat = tools.forSession('pure-chat-session')
    expect(await pureChat.checkCompletion('pure-req-1')).toEqual({ status: 'pass' })
    // Subsequent pure-chat requestId without tool calls also passes
    expect(await pureChat.checkCompletion('pure-req-2')).toEqual({ status: 'pass' })

    // Pending write still blocks even when requestId differs
    pureChat.store.beginPendingOperation({ targetId: pureChat.session, snapshotId: 'lock-p', expectedVersion: 0, waitFor: 'dispatch' })
    expect((await pureChat.checkCompletion('pure-req-3')).status).toBe('blocked')

    // Inventory registered for inv-req-1 keeps mismatched requestId strictly blocked
    const invSession = tools.forSession('inv-strict-session')
    invSession.beginInventory('inv-req-1', [root])
    expect(await invSession.checkCompletion('inv-req-other')).toEqual({
      status: 'blocked',
      text: 'The request changed; the completion status of this turn cannot be confirmed.',
    })
  })

  it('captures redacted SFT trajectories from verified read-only observations without forging outcome=verified', async () => {
    const session = tools.forSession('sft-capture')
    session.activate('task-sft', 'req-sft-1')
    session.recordUserTurn('Observe the foreground window without a screenshot and list the directory in the terminal; do not leak the api_key=sk-demo-secret123456 in F:\\private\\vault')

    // 1. Read-only computer_observe with digest -> stores redacted SFT, keeps receipt.outcome='unknown'
    await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-sft-1',
      arguments: { includeScreenshot: false, deltaOnly: true },
    }, async () => ({
      structuredContent: { status: 'ok' },
      decisionEvidence: { digest: 'obs-digest-1' },
    }))

    // 2. Read-only terminal_exec with digest -> appends second tool call to redacted SFT
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-sft-1',
      arguments: { command: 'Get-ChildItem' },
    }, async () => ({
      structuredContent: { status: 'executed', stdout: 'a.ts\nb.ts' },
      decisionEvidence: { digest: 'term-digest-1' },
    }))

    // 3. Follow-up recovery turn under the same goal keeps both tools under the original redacted task goal.
    session.activate('task-sft', 'req-sft-2')
    session.recordUserTurn('One more thing: run Get-ChildItem directly in the terminal')
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-sft-2',
      arguments: { command: 'Get-ChildItem', call_summary: 'List current directory', call_icon: ['terminal'] },
    }, async () => ({
      structuredContent: { status: 'executed', stdout: 'a.ts\nb.ts' },
      decisionEvidence: { digest: 'term-digest-2' },
    }))

    // 4. Unverified mutation, failed call, and approval_pending MUST NOT produce sftSample
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-sft-2',
      arguments: { command: 'Set-Content tmp.txt secret' },
    }, async () => ({
      structuredContent: { status: 'executed' },
      decisionEvidence: { digest: 'mut-digest-1' },
    }))
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-sft-2',
      arguments: { command: 'Get-ChildItem' },
    }, async () => ({
      isError: true,
      structuredContent: { status: 'failed' },
    }))
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-sft-2',
      arguments: { command: 'dir' },
    }, async () => ({
      structuredContent: { status: 'approval_required', approval: 'manual' },
    }))

    const entries = replay.getAllEntries()
    // Deferred manual approval_required intentionally does not settle into the replay buffer yet.
    expect(entries).toHaveLength(5)
    expect(entries[0].record.receipt?.outcome).toBe('unknown')
    expect(entries[0].record.sftSample?.stratum).toBe('tool_verified')
    expect(entries[0].record.sftSample?.completion).toContain('"name":"computer_observe"')
    expect(entries[0].record.sftSample?.messages[1].content).not.toContain('sk-demo-secret123456')
    expect(entries[0].record.sftSample?.messages[1].content).not.toContain('F:\\private\\vault')

    expect(entries[1].record.receipt?.outcome).toBe('unknown')
    expect(entries[1].record.sftSample?.completion).toContain('"name":"computer_observe"')
    expect(entries[1].record.sftSample?.completion).toContain('"name":"terminal_exec"')
    expect(entries[1].record.sftSample?.completion).toContain('Get-ChildItem')
    expect(entries[1].record.sftSample?.completion).toContain('"call_summary"')
    expect(entries[1].record.sftSample?.completion).toContain('"call_icon"')

    expect(entries[2].record.sftSample?.messages[1].content).toContain('Observe the foreground window')
    expect(entries[2].record.sftSample?.messages[1].content).not.toContain('sk-demo-secret123456')
    expect(entries[2].record.sftSample?.completion).toContain('"name":"computer_observe"')
    expect(entries[2].record.sftSample?.completion).toContain('"name":"terminal_exec"')
    expect(entries[2].record.sftSample?.completion).toContain('List current directory')

    expect(entries[3].record.sftSample).toBeUndefined()
    expect(entries[4].record.sftSample).toBeUndefined()
  })

  it('filters drive-root cwd from SFT, captures runtime prompt/tools/observe receipt, and caps oversized terminal output for compact local mode', async () => {
    const compactTools = new ChatTools(root, async items => items.join('\n'), replay, () => true)
    const session = compactTools.forSession('sft-aligned-session')
    session.activate('task-align', 'req-align-1')
    session.setRuntimePromptContext({
      systemPrompt: 'AIRI runtime prompt with secret F:\\private\\vault api_key=sk-sys-secret999999',
      tools: [
        { type: 'function', function: { name: 'computer_observe', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'terminal_exec', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
      ],
    })
    session.recordUserTurn('Check the foreground window and list the current directory files')

    await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-align-1',
      arguments: { includeScreenshot: false },
    }, async () => ({
      content: [{ type: 'text', text: '[Desktop Observe] Code.exe\n  Windows: 9' }],
      structuredContent: { status: 'ok' },
      decisionEvidence: { digest: 'obs-align-1' },
    }))

    // Drive-root listings must NOT enter SFT.
    for (const rootCwd of ['/', 'C:\\']) {
      await session.call('terminal_exec', {
        name: 'airi-terminal::terminal_exec',
        requestId: 'req-align-1',
        arguments: { command: 'Get-ChildItem', cwd: rootCwd },
      }, async () => ({
        content: [{ type: 'text', text: 'huge root listing' }],
        structuredContent: { status: 'executed', stdout: 'huge root listing' },
        decisionEvidence: { digest: `root-${rootCwd}` },
      }))
    }

    // Normal cwd: "." should be stripped from SFT args, and oversized output capped for local context while kept full in vault.
    const bigOutput = 'L'.repeat(5_000)
    const cappedResult = await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-align-1',
      arguments: { command: 'Get-ChildItem', cwd: '.' },
    }, async () => ({
      content: [{ type: 'text', text: bigOutput }],
      structuredContent: { status: 'executed', stdout: 'a.ts' },
      decisionEvidence: { digest: 'term-ok-1' },
    }))

    const firstPart = cappedResult.content?.[0]
    const returnedText = firstPart?.type === 'text' && typeof firstPart.text === 'string' ? firstPart.text : ''
    expect(returnedText.length).toBeLessThan(2_600)
    expect(returnedText).toContain('truncated for local context')
    const evidenceId = (cappedResult.structuredContent as { evidenceId?: string }).evidenceId!
    expect(session.readEvidence(evidenceId, 0, 6_000).entry?.redactedContent).toContain('L'.repeat(4_000))

    const all = replay.getAllEntries()
    expect(all[1].record.sftSample).toBeUndefined()
    expect(all[2].record.sftSample).toBeUndefined()
    const aligned = all[3].record.sftSample!
    expect(aligned.messages[0].content).toContain('AIRI runtime prompt')
    expect(aligned.messages[0].content).not.toContain('sk-sys-secret999999')
    expect(aligned.messages[0].content).not.toContain('F:\\private\\vault')
    expect(aligned.tools).toHaveLength(2)
    expect(aligned.observeToolResult).toContain('[Desktop Observe] Code.exe')
    expect(aligned.completion).toContain('"command":"Get-ChildItem"')
    expect(aligned.completion).not.toContain('"cwd":"."')
  })

  it('preserves wider runtime tool schema when follow-up turn supplies a strict subset, and resets on a new goal', async () => {
    const tools = new ChatTools(root, async items => items.join('\n'), replay, () => true)
    const session = tools.forSession('tool-width-session')
    session.activate('task-w1', 'req-w1')
    session.recordUserTurn('Check the desktop window and list the directory with the terminal')

    const sixTools = [
      'terminal_exec',
      'computer_observe',
      'computer_act',
      'computer_verify',
      'dual_path_delegate',
      'dual_path_read_evidence',
    ].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))
    const threeSubset = [
      'terminal_exec',
      'dual_path_delegate',
      'dual_path_read_evidence',
    ].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))

    session.setRuntimePromptContext({ systemPrompt: 'Six-tool prompt', tools: sixTools })
    session.setRuntimePromptContext({ systemPrompt: 'Three-tool subset prompt', tools: threeSubset })

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-w1',
      arguments: { command: 'Get-ChildItem' },
    }, async () => ({
      content: [{ type: 'text', text: 'file.ts' }],
      structuredContent: { status: 'executed', stdout: 'file.ts' },
      decisionEvidence: { digest: 'w1-term' },
    }))

    expect(replay.getAllEntries()[0].record.sftSample?.tools).toHaveLength(6)

    // Starting a brand-new session/goal clears runtimeTools so a narrower task starts fresh.
    const freshSession = tools.forSession('tool-width-session-2')
    freshSession.activate('task-w2', 'req-w2')
    freshSession.recordUserTurn('Use only the terminal to check the path')
    freshSession.setRuntimePromptContext({ systemPrompt: 'Three-tool task', tools: threeSubset })
    await freshSession.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-w2',
      arguments: { command: 'Get-Location' },
    }, async () => ({
      content: [{ type: 'text', text: 'C:\\work' }],
      structuredContent: { status: 'executed', stdout: 'C:\\work' },
      decisionEvidence: { digest: 'w2-term' },
    }))
    expect(replay.getAllEntries()[1].record.sftSample?.tools).toHaveLength(3)
  })

  it('keeps wider runtimeTools across separate requestIds within the same session when recordPromptContext precedes activate()', async () => {
    const tools = new ChatTools(root, async items => items.join('\n'), replay, () => true)
    const session = tools.forSession('stage-ui-order-session')
    session.recordUserTurn('Check the desktop window and list the directory with the terminal')

    const sixTools = [
      'terminal_exec',
      'computer_observe',
      'computer_act',
      'computer_verify',
      'dual_path_delegate',
      'dual_path_read_evidence',
    ].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))
    const threeSubset = [
      'terminal_exec',
      'dual_path_delegate',
      'dual_path_read_evidence',
    ].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))

    // Stage UI calls recordPromptContext before call() triggers activate(requestId).
    session.setRuntimePromptContext({ systemPrompt: 'Six-tool prompt', tools: sixTools })
    await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-first',
      arguments: { includeScreenshot: false },
    }, async () => ({
      content: [{ type: 'text', text: '[Desktop Observe] Code.exe\n  Windows: 4' }],
      structuredContent: { status: 'ok' },
      decisionEvidence: { digest: 'obs-order-1' },
    }))

    session.setRuntimePromptContext({ systemPrompt: 'Three-tool subset', tools: threeSubset })
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-second',
      arguments: { command: 'Get-ChildItem' },
    }, async () => ({
      content: [{ type: 'text', text: 'file.ts' }],
      structuredContent: { status: 'executed', stdout: 'file.ts' },
      decisionEvidence: { digest: 'term-order-2' },
    }))

    const entries = replay.getAllEntries()
    expect(entries).toHaveLength(2)
    expect(entries[0].record.sftSample?.tools).toHaveLength(6)
    expect(entries[1].record.sftSample?.tools).toHaveLength(6)
  })

  it('captures redacted terminalToolResult on verified read-only terminal_exec calls', async () => {
    const tools = new ChatTools(root, async items => items.join('\n'), replay, () => true)
    const session = tools.forSession('terminal-result-sft-session')
    session.activate('task-tr1', 'req-tr1')
    session.recordUserTurn('Check the current directory files; do not leak the secret')

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-tr1',
      arguments: { command: 'Get-ChildItem' },
    }, async () => ({
      content: [{ type: 'text', text: 'notes.md\napi_key=sk-supersecret1234567890' }],
      structuredContent: { status: 'executed', stdout: 'notes.md' },
      decisionEvidence: { digest: 'term-tr-1' },
    }))

    const sample = replay.getAllEntries()[0].record.sftSample
    expect(sample?.terminalToolResult).toBeDefined()
    expect(sample!.terminalToolResult).toContain('notes.md')
    expect(sample!.terminalToolResult).not.toContain('sk-supersecret1234567890')
    expect(JSON.parse(sample!.terminalToolResult!)).toMatchObject({
      dispatchOutcome: 'response_received',
      structuredContent: {
        hostReceipt: {
          dispatch: 'sent',
          outcome: 'unknown',
          reasonCode: 'process_finished_without_business_proof',
        },
      },
    })
  })

  it('stamps weekId, captures delivered computer_act SFT with origin, and emits autonomy episodes', async () => {
    const episodes: Array<Record<string, unknown>> = []
    const tools = new ChatTools(
      root,
      async items => items.join('\n'),
      replay,
      () => true,
      () => ({
        modelId: 'qwen2.5-3b-l4-merged',
        backend: 'llama-gguf',
        adapterId: 'w1-lora.gguf',
        personaVectorActive: true,
        personaVectorScale: 0.35,
      }),
      ep => episodes.push(ep as unknown as Record<string, unknown>),
    )
    const session = tools.forSession('episode-telemetry-session')
    session.activate('task-ep-1', 'req-ep-1')
    session.recordUserTurn('Open Notepad and scroll down to take a look')
    session.markDelegated()

    await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-ep-1',
      arguments: { includeScreenshot: false },
    }, async () => ({
      content: [{ type: 'text', text: '[Desktop Observe] AiriDemoNotes.exe' }],
      structuredContent: { status: 'ok' },
      decisionEvidence: { digest: 'obs-ep-1' },
    }))

    await session.call('computer_act', {
      name: 'airi-terminal::computer_act',
      requestId: 'req-ep-1',
      arguments: { action: 'scroll', deltaY: -360 },
    }, async () => ({
      content: [{ type: 'text', text: 'Scrolled -360' }],
      structuredContent: {
        status: 'executed',
        modelDecision: { kind: 'model_decision', toolName: 'computer_act', decisionId: 'dec-ep-1' },
        authorization: { kind: 'authorization', status: 'granted', source: 'host' },
        execution: { kind: 'execution', status: 'delivered', dispatch: 'accepted', executionId: 'exec-ep-1', doNotReplay: false },
        businessVerification: { kind: 'business_verification', status: 'verified', executionId: 'exec-ep-1', evidenceRef: 'ev-ep-1' },
      },
    }))

    const entries = replay.getAllEntries()
    expect(entries).toHaveLength(2)
    expect(entries[0].record.weekId).toMatch(/^\d{4}-W\d{2}$/)
    expect(entries[1].record.sftSample?.origin).toBe('external_advice')
    expect(entries[1].record.sftSample?.actionToolResults).toHaveLength(1)
    expect(entries[1].record.sftSample?.completion).toContain('computer_act')

    expect(episodes.length).toBeGreaterThanOrEqual(1)
    const latest = episodes[episodes.length - 1]
    expect(latest).toMatchObject({
      outcome: 'delegated_to_a',
      modelId: 'qwen2.5-3b-l4-merged',
      adapterId: 'w1-lora.gguf',
      personaVectorActive: true,
      personaVectorScale: 0.35,
      verified: true,
      delegationCount: 1,
      toolCallCount: 2,
    })
  })

  it('classifies clean read-only tasks as independent_local (verified: false) without false failures', async () => {
    const episodes: Array<Record<string, unknown>> = []
    const tools = new ChatTools(
      root,
      async items => items.join('\n'),
      replay,
      () => true,
      undefined,
      ep => episodes.push(ep as unknown as Record<string, unknown>),
    )
    const session = tools.forSession('readonly-autonomy')
    session.activate('task-ro-1', 'req-ro-1')
    session.recordUserTurn('Show me the current directory and git status')

    await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-ro-1',
      arguments: { includeScreenshot: false },
    }, async () => ({
      content: [{ type: 'text', text: '[Desktop Observe] Code.exe' }],
      structuredContent: { status: 'ok' },
      decisionEvidence: { digest: 'ro-obs-1' },
    }))

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-ro-1',
      arguments: { command: 'git status' },
    }, async () => ({
      content: [{ type: 'text', text: 'On branch main' }],
      structuredContent: { status: 'executed', stdout: 'On branch main' },
      decisionEvidence: { digest: 'ro-term-1' },
    }))

    const latest = episodes[episodes.length - 1]
    expect(latest).toMatchObject({
      outcome: 'independent_local',
      verified: false,
      toolCallCount: 2,
    })
  })

  it('revokes wrong attempt durably on user correction and preserves chronological computer_act steps', async () => {
    const tools = new ChatTools(root, async items => items.join('\n'), replay, () => true)
    const session = tools.forSession('correction-and-multistep')
    session.activate('task-ms-1', 'req-ms-1')
    session.recordUserTurn('Look at this window, scroll down, and click the button')

    const executedAct = (id: string, text: string) => ({
      content: [{ type: 'text', text }],
      structuredContent: {
        status: 'executed',
        modelDecision: { kind: 'model_decision', toolName: 'computer_act', decisionId: `dec-${id}` },
        authorization: { kind: 'authorization', status: 'granted', source: 'host' },
        execution: { kind: 'execution', status: 'delivered', dispatch: 'accepted', executionId: `exec-${id}`, doNotReplay: false },
        businessVerification: { kind: 'business_verification', status: 'verified', executionId: `exec-${id}`, evidenceRef: `ev-${id}` },
      },
    })

    // Wrong first attempt
    await session.call('computer_act', {
      name: 'airi-terminal::computer_act',
      requestId: 'req-ms-1',
      arguments: { action: 'focus', app: 'WrongApp.exe' },
    }, async () => executedAct('bad-1', 'Focused WrongApp.exe'))

    const badAttemptId = replay.getAllEntries()[0].record.attemptId
    expect(badAttemptId).toBeTruthy()

    // User corrects colloquially -> revokes bad attempt on disk!
    expect(session.recordUserTurn('No, not this window — switch to RightApp.exe').kind).toBe('correction')
    expect(replay.isAttemptRevoked(badAttemptId)).toBe(true)
    expect(replay.getAllEntries()).toHaveLength(0)

    // Corrected multi-step computer_act sequence: focus -> scroll -> click
    const stepArgs = [
      { action: 'focus', app: 'RightApp.exe' },
      { action: 'scroll', deltaY: -360 },
      { action: 'click', targetId: 't_1' },
    ]
    for (const [idx, args] of stepArgs.entries()) {
      await session.call('computer_act', {
        name: 'airi-terminal::computer_act',
        requestId: 'req-ms-2',
        arguments: args,
      }, async () => executedAct(`ok-${idx}`, `ok ${args.action}`))
    }

    const kept = replay.getAllEntries()
    expect(kept).toHaveLength(3)
    const firstCorrected = kept[0].record.sftSample
    expect(firstCorrected?.rejectedCompletion).toContain('WrongApp.exe')
    const lastCorrected = kept[2].record.sftSample
    expect(lastCorrected?.steps).toHaveLength(3)
    expect(lastCorrected?.completion).toContain('RightApp.exe')
    expect(lastCorrected?.completion).toContain('-360')
    expect(lastCorrected?.completion).toContain('t_1')
  })

  it('attaches error-triggered library hints after truncation and records rescue telemetry', async () => {
    const libraryDir = join(root, 'libraries')
    const library = new OperationalLibrary({ userDir: libraryDir })
    const episodes: Array<Record<string, unknown>> = []
    const toolsWithLibrary = new ChatTools(
      root,
      async items => items.join('\n'),
      replay,
      () => true,
      () => ({ modelId: 'qwen2.5-3b-test', backend: 'llama-gguf', adapterId: 'base', personaVectorActive: false }),
      ep => episodes.push(ep as unknown as Record<string, unknown>),
      library,
    )
    const session = toolsWithLibrary.forSession('library-rescue')
    session.activate('task-lib-1', 'req-lib-1')
    session.recordUserTurn('See what files are in the E drive')

    const oversizedError = `${'x'.repeat(4_000)}\nCommand failed with exit code 124 (15010ms). Error output: "process timeout after 15000ms"`
    const failedRes = await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-lib-1',
      arguments: { command: 'Get-ChildItem -Path E: -Recurse -Force -ErrorAction SilentlyContinue' },
    }, async () => ({
      content: [{ type: 'text', text: oversizedError }],
      structuredContent: { status: 'failed', exitCode: 124 },
    }))

    const textParts = (failedRes.content ?? []).filter(part => part.type === 'text').map(part => part.text)
    expect(textParts.join('\n')).toContain('truncated for local context')
    expect(textParts.join('\n')).toContain('[Library reference: win-list-drive-shallow]')
    expect(failedRes.structuredContent?.libraryHint).toMatchObject({
      cardId: 'win-list-drive-shallow',
      lane: 'terminal',
      source: 'builtin',
    })
    expect(library.getStats()['win-list-drive-shallow']?.errorHintCount).toBe(1)
    expect(episodes[episodes.length - 1]).toMatchObject({ outcome: 'failed' })

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-lib-1',
      arguments: { command: 'Get-ChildItem -LiteralPath \'E:\\\' -Force' },
    }, async () => ({
      content: [{ type: 'text', text: 'research\ntools' }],
      structuredContent: { status: 'executed', stdout: 'research\ntools' },
      decisionEvidence: { digest: 'ok-shallow-e' },
    }))

    expect(library.getStats()['win-list-drive-shallow']?.rescuedCount).toBe(1)
    expect(episodes[episodes.length - 1]).toMatchObject({ outcome: 'sidecar_recovered' })
    const saved = replay.getAllEntries()
    const rescuedSample = saved.at(-1)?.record.sftSample
    expect(rescuedSample?.rejectedCompletion).toContain('-Recurse')
  })

  it('attaches only safe read-only verification hints when outcome is unknown', async () => {
    const library = new OperationalLibrary({ userDir: join(root, 'libraries-unknown') })
    const toolsWithLibrary = new ChatTools(
      root,
      async items => items.join('\n'),
      replay,
      () => true,
      undefined,
      undefined,
      library,
    )
    const session = toolsWithLibrary.forSession('library-unknown')
    session.activate('task-unk-1', 'req-unk-1')

    const unknownRes = await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-unk-1',
      arguments: { command: 'Set-Content -Path draft.txt -Value ok' },
    }, async () => ({
      dispatchOutcome: 'outcome_unknown',
      isError: true,
      content: [{ type: 'text', text: 'MCP response lost.' }],
      structuredContent: { status: 'unknown', doNotReplay: true },
    }))

    const hintMeta = unknownRes.structuredContent?.libraryHint as { cardId?: string } | undefined
    expect(hintMeta?.cardId).toBe('win-unknown-write-verify-only')
    const joined = (unknownRes.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')
    expect(joined).toContain('read-only command')
  })

  it('derives digest for real-shape read-only terminal_exec, records independent_local episode, and trims trailing spaces before capping', async () => {
    const episodes: Array<Record<string, unknown>> = []
    const toolsWithEpisodes = new ChatTools(
      root,
      async items => items.join('\n'),
      replay,
      () => true,
      () => ({ modelId: 'qwen2.5-3b-test', backend: 'llama-gguf', adapterId: 'base', personaVectorActive: false }),
      ep => episodes.push(ep as unknown as Record<string, unknown>),
    )
    const session = toolsWithEpisodes.forSession('real-shape-term')
    session.activate('task-real-term', 'req-real-term')
    session.recordUserTurn('See what folders are in the E drive')

    const paddedStdout = Array.from({ length: 20 }, (_, i) => `dir_${i}${' '.repeat(130)}`).join('\n')
    expect(paddedStdout.length).toBeGreaterThan(2_400)

    const res = await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-real-term',
      arguments: { command: 'Get-ChildItem -LiteralPath \'E:\\\' -Force' },
    }, async () => ({
      content: [{ type: 'text', text: paddedStdout }],
      structuredContent: {
        status: 'executed',
        result: { stdout: paddedStdout, exitCode: 0 },
      },
    }))

    expect(res.decisionEvidence?.digest).toBeTruthy()
    expect(episodes.at(-1)).toMatchObject({ outcome: 'independent_local', verified: false })
    expect(replay.getAllEntries().at(-1)?.record.sftSample?.completion).toContain('Get-ChildItem')

    const outText = (res.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')
    expect(outText).not.toContain('truncated for local context')
    expect(outText).toContain('dir_19')
  })

  it('does not acquire a pending write lock for in-flight read-only terminal_exec commands', async () => {
    const session = tools.forSession('readonly-no-lock')
    session.activate('task-ro-lock', 'req-ro-lock')

    const pending = Promise.withResolvers<ElectronMcpCallToolResult>()
    const inFlight = session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-ro-lock',
      arguments: { command: 'Get-ChildItem -LiteralPath \'E:\\\' -Force' },
    }, () => pending.promise)

    expect(session.store.getActivePending()).toBeUndefined()
    expect(session.getTaskState().hasPendingWrite).toBe(false)
    expect(await session.checkCompletion('req-ro-lock')).toEqual({ status: 'pass' })

    pending.resolve({
      content: [{ type: 'text', text: 'research\ntools' }],
      structuredContent: { status: 'executed', result: { stdout: 'research\ntools', exitCode: 0 } },
    })
    await inFlight
    expect(session.store.getActivePending()).toBeUndefined()
  })

  it('does not lock taskState.goal or poison SFT prompts on casual greetings like hi', async () => {
    const session = tools.forSession('greeting-not-goal')
    session.activate('task-greet', 'req-greet-1')

    expect(session.recordUserTurn('hi')).toEqual({ ok: true, kind: 'none' })
    expect(session.recordUserTurn('[2026-12-31 02:11] what are you doing')).toEqual({ ok: true, kind: 'none' })
    expect(session.getTaskState().taskState.goal).toBeUndefined()

    expect(session.recordUserTurn('See what folders are in the E drive')).toEqual({ ok: true, kind: 'goal' })
    expect(session.getTaskState().taskState.goal).toBe('See what folders are in the E drive')

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-greet-1',
      arguments: { command: 'Get-ChildItem -LiteralPath \'E:\\\' -Force' },
    }, async () => ({
      content: [{ type: 'text', text: 'airi\nresearch' }],
      structuredContent: { status: 'executed', result: { stdout: 'airi\nresearch', exitCode: 0 } },
    }))

    const lastSft = replay.getAllEntries().at(-1)?.record.sftSample
    const userPrompt = lastSft?.messages.find(m => m.role === 'user')?.content
    expect(userPrompt).toContain('See what folders are in the E drive')
    expect(userPrompt).not.toBe('hi')
  })

  it('does not record policy/approval refusals as model failed autonomy episodes', async () => {
    const episodes: Array<Record<string, unknown>> = []
    const toolsWithEpisodes = new ChatTools(
      root,
      async items => items.join('\n'),
      replay,
      () => true,
      () => ({ modelId: 'qwen3.5-9b-test', backend: 'llama-gguf', adapterId: 'base', personaVectorActive: false }),
      ep => episodes.push(ep as unknown as Record<string, unknown>),
    )
    const session = toolsWithEpisodes.forSession('policy-refusal-not-failed')
    session.activate('task-policy-1', 'req-policy-1')
    session.recordUserTurn('See what files are in the E drive')

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-policy-1',
      arguments: { command: 'Get-ChildItem -LiteralPath \'E:\\\' -Force' },
    }, async () => ({
      isError: true,
      structuredContent: { status: 'denied', reason: 'approval_not_granted' },
      content: [{ type: 'text', text: 'Terminal execution denied by user.' }],
    }))

    // Denied approval must not emit a failed episode or pollute subsequent clean completion.
    expect(episodes).toHaveLength(0)

    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-policy-1',
      arguments: { command: 'Get-ChildItem -LiteralPath \'E:\\\' -Force' },
    }, async () => ({
      content: [{ type: 'text', text: 'airi\nresearch' }],
      structuredContent: { status: 'executed', result: { stdout: 'airi\nresearch', exitCode: 0 } },
    }))

    expect(episodes.at(-1)).toMatchObject({ outcome: 'independent_local', verified: false })
  })

  it('compacts bloated duplicate structuredContent blobs for local models while keeping receipts and evidenceId', async () => {
    const compactTools = new ChatTools(root, async items => items.join('\n'), replay, () => true)
    const session = compactTools.forSession('compact-sc-session')
    session.activate('task-sc', 'req-sc-1')

    const res = await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-sc-1',
      arguments: { command: 'Start-Process steam' },
    }, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Command failed with exit code 1.' }],
      structuredContent: {
        status: 'failed',
        result: {
          content: [{ type: 'text', text: 'X'.repeat(4000) }],
          structuredContent: {
            backendResult: { exitCode: 1, timedOut: false, effectiveCwd: 'C:\\work', stderr: 'Y'.repeat(4000) },
          },
        },
        transparency: { intent: 'dup', outcome: 'Z'.repeat(2000) },
        modelDecision: { kind: 'model_decision', decisionId: 'd1' },
        execution: { executionId: 'exec-1', status: 'delivered', dispatch: 'accepted' },
      },
    }))

    const serialized = JSON.stringify(res.structuredContent)
    expect(serialized.length).toBeLessThan(800)
    expect(res.structuredContent).toMatchObject({
      status: 'failed',
      execution: { executionId: 'exec-1', status: 'delivered', dispatch: 'accepted' },
      backendResult: { exitCode: 1, timedOut: false, effectiveCwd: 'C:\\work' },
    })
    expect(res.structuredContent).not.toHaveProperty('result')
    expect(res.structuredContent).not.toHaveProperty('transparency')
    expect(res.structuredContent).not.toHaveProperty('modelDecision')
    expect(res.structuredContent?.evidenceId).toBeTruthy()
  })
})
