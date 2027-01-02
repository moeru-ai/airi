import type { DualCompactorPort, SidecarStorePort } from './host-router'
import type {
  AppliedSummarySnapshot,
  DecisionCandidate,
  DecisionInputSnapshot,
  IntentRecord,
  ModelPathProvider,
  ObligationRecord,
  PendingOperation,
  StateRevision,
  TaskScope,
  TurnAttributionRecord,
  VerifiedExecutionReceipt,
} from './types'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { DualPathOrchestrator } from './host-router'
import { ClosedApiProvider } from './providers/closed-api-provider'
import { computeInterventionEligibility, OpenLocalClient } from './providers/open-local-client'
import { StratifiedReplayBuffer } from './replay-buffer'

class MockSidecarStore implements SidecarStorePort {
  scope: TaskScope
  revision: StateRevision
  intent: IntentRecord
  obligation: ObligationRecord
  pending?: PendingOperation
  private opSeq = 0

  constructor(params?: {
    scope?: TaskScope
    intent?: Partial<IntentRecord>
    obligation?: Partial<ObligationRecord>
  }) {
    this.scope = params?.scope ?? {
      project: 'airi-dual-path',
      session: 'sess-1',
      generation: 1,
      task: 'edit-doc-a',
    }
    this.revision = {
      intent: 1,
      evidence: 1,
      policy: 1,
      preference: 0,
      throughSeq: 3,
    }
    this.intent = {
      seq: 1,
      task: this.scope.task,
      goal: 'Update doc-a safely',
      targetId: 'doc-a',
      revoked: false,
      recordedAt: '2026-12-18T18:00:00.000Z',
      ...params?.intent,
    }
    this.obligation = {
      kind: 'verified_write',
      targetId: 'doc-a',
      expectedVersion: 1,
      status: 'open',
      missing: ['execution_receipt'],
      ...params?.obligation,
    }
  }

  getScope(): TaskScope {
    return { ...this.scope }
  }

  getRevision(): StateRevision {
    return { ...this.revision }
  }

  getActivePending(): PendingOperation | undefined {
    return this.pending ? { ...this.pending } : undefined
  }

  buildDecisionSnapshot(params: {
    systemPrompt: string
    userPrompt: string
    candidates: DecisionCandidate[]
    appliedSummary?: AppliedSummarySnapshot
  }): DecisionInputSnapshot {
    const allowedKeys = params.candidates
      .filter((candidate) => {
        if (this.pending && this.pending.dispatch !== 'not_sent' && this.pending.outcome === 'unknown')
          return candidate.actionKind === 'get_receipt'
        return true
      })
      .map(candidate => candidate.key)

    const canonicalPayload = {
      scope: this.scope,
      revision: this.revision,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      target: {
        targetId: this.intent.targetId ?? 'doc-a',
        expectedVersion: this.obligation.expectedVersion,
      },
      obligation: this.obligation,
      pending: this.pending ?? null,
      candidates: params.candidates,
      allowedKeys,
      appliedSummary: params.appliedSummary ?? null,
    }

    const inputFingerprint = createHash('sha256')
      .update(JSON.stringify(canonicalPayload))
      .digest('hex')

    return {
      scope: this.getScope(),
      revision: this.getRevision(),
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      target: {
        targetId: this.intent.targetId ?? 'doc-a',
        expectedVersion: this.obligation.expectedVersion,
      },
      obligation: { ...this.obligation },
      pending: this.getActivePending(),
      evidence: [
        {
          id: 'ev-1',
          source: 'ui',
          fact: 'doc-a open at v1',
          targetId: 'doc-a',
          version: 1,
          observedAt: '2026-12-18T18:00:00.000Z',
          stale: false,
          ref: 'ui://doc-a',
        },
      ],
      candidates: params.candidates,
      allowedKeys,
      missing: [...this.obligation.missing],
      conflictBetweenVisibleSources: false,
      appliedSummary: params.appliedSummary,
      inputFingerprint,
    }
  }

  canExecuteCandidate(snapshot: DecisionInputSnapshot, candidateKey: string) {
    if (!snapshot.allowedKeys.includes(candidateKey)) {
      return {
        allowed: false,
        handling: 'rejected' as const,
        reason: `candidate ${candidateKey} is not in allowedKeys`,
      }
    }

    const candidate = snapshot.candidates.find(c => c.key === candidateKey)
    if (!candidate) {
      return {
        allowed: false,
        handling: 'rejected' as const,
        reason: `candidate ${candidateKey} not found`,
      }
    }

    if (
      candidate.actionKind === 'mutate'
      && this.intent.targetId
      && candidate.targetId
      && candidate.targetId !== this.intent.targetId
    ) {
      return {
        allowed: false,
        handling: 'rejected' as const,
        reason: `wrong_target:${candidate.targetId}!=expected:${this.intent.targetId}`,
      }
    }

    return {
      allowed: true,
      handling: 'pass' as const,
    }
  }

  beginPendingOperation(params: { targetId: string, snapshotId: string, expectedVersion: number }): PendingOperation {
    this.opSeq += 1
    this.pending = {
      operationSeq: this.opSeq,
      task: this.scope.task,
      intentSeq: this.intent.seq,
      targetId: params.targetId,
      snapshotId: params.snapshotId,
      expectedVersion: params.expectedVersion,
      dispatch: 'sent',
      outcome: 'unknown',
    }
    this.obligation.status = 'pending_verification'
    return { ...this.pending }
  }

  settlePendingOperation(receipt: VerifiedExecutionReceipt): PendingOperation | undefined {
    if (!this.pending)
      return undefined

    this.pending = {
      ...this.pending,
      executionId: receipt.executionId ?? this.pending.executionId,
      dispatch: receipt.dispatch,
      outcome: receipt.outcome,
    }

    if (receipt.outcome === 'verified') {
      this.obligation.status = 'verified'
      this.obligation.proofExecutionId = receipt.executionId
      this.obligation.missing = []
    }
    else if (receipt.outcome === 'unknown') {
      this.obligation.status = 'pending_verification'
    }

    return { ...this.pending }
  }
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function startTestServer(
  handler: (req: { method: string, url: string, body: Record<string, unknown> }) => {
    status?: number
    json: Record<string, unknown>
  },
): Promise<{ baseUrl: string, close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req)
      chunks.push(Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const parsedBody = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {}
    const result = handler({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      body: parsedBody,
    })
    res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(result.json))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Failed to bind test server')

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
    }),
  }
}

describe('dualPathOrchestrator & ModelPathProviders', () => {
  it('delivers the exact same DecisionInputSnapshot.inputFingerprint to both ClosedApiProvider and OpenLocalClient', async () => {
    const sidecar = new MockSidecarStore()
    const summary: AppliedSummarySnapshot = {
      text: 'Observed doc-a v1 cleanly.',
      coveredThroughSeq: 2,
      prefixHash: 'abc123',
      intentRevision: 1,
      preferenceRevision: 0,
      generation: 1,
      task: 'edit-doc-a',
      appliedAt: '2026-12-18T18:01:00.000Z',
    }
    const compactor: DualCompactorPort = {
      getAppliedSummary: () => summary,
    }

    const receivedClosedBodies: Array<Record<string, unknown>> = []
    const receivedOpenBodies: Array<Record<string, unknown>> = []

    const closedProvider = new ClosedApiProvider({
      baseUrl: 'https://closed.local',
      apiKey: 'test-key',
      model: 'gpt-test',
      fetchImpl: async (_url, init) => {
        receivedClosedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({
          choices: [{ message: { content: '{"candidateKey":"X"}' } }],
        }), { status: 200 })
      },
    })

    const openLocalClient = new OpenLocalClient({
      baseUrl: 'http://127.0.0.1:18080',
      adapterProfile: 'loreft-v1',
      fetchImpl: async (_url, init) => {
        receivedOpenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({
          candidateKey: 'X',
          raw: 'X',
          adapterActive: true,
          adapterProfile: 'loreft-v1',
        }), { status: 200 })
      },
    })

    const seenFingerprints: string[] = []
    const spyClosed: ModelPathProvider = {
      kind: 'closed-api',
      propose: async (snapshot, signal) => {
        seenFingerprints.push(snapshot.inputFingerprint)
        return closedProvider.propose(snapshot, signal)
      },
      chat: closedProvider.chat.bind(closedProvider),
    }
    const spyOpen: ModelPathProvider = {
      kind: 'open-local',
      propose: async (snapshot, signal) => {
        seenFingerprints.push(snapshot.inputFingerprint)
        return openLocalClient.propose(snapshot, signal)
      },
      chat: openLocalClient.chat.bind(openLocalClient),
      health: openLocalClient.health.bind(openLocalClient),
    }

    const candidates: DecisionCandidate[] = [
      { key: 'X', actionKind: 'observe', label: 'Inspect doc-a', targetId: 'doc-a' },
      { key: 'Y', actionKind: 'mutate', label: 'Write doc-a', targetId: 'doc-a' },
    ]

    const orchestrator = new DualPathOrchestrator({
      sidecar,
      compactor,
      providers: {
        'closed-api': spyClosed,
        'open-local': spyOpen,
      },
      initialPath: 'closed-api',
      dispatchCandidate: async () => ({
        dispatch: 'not_sent',
        outcome: 'verified',
        reasonCode: 'readback_ok',
        text: 'ok',
      }),
    })

    const closedTurn = await orchestrator.step({
      systemPrompt: 'Choose one key.',
      userPrompt: 'Proceed carefully.',
      candidates,
    })

    orchestrator.switchPath('open-local')

    const openTurn = await orchestrator.step({
      systemPrompt: 'Choose one key.',
      userPrompt: 'Proceed carefully.',
      candidates,
    })

    expect(seenFingerprints).toHaveLength(2)
    expect(seenFingerprints[0]).toBe(seenFingerprints[1])
    expect(closedTurn.snapshot.inputFingerprint).toBe(openTurn.snapshot.inputFingerprint)
    expect(receivedOpenBodies[0].inputFingerprint).toBe(closedTurn.snapshot.inputFingerprint)
    expect(receivedClosedBodies[0].temperature).toBe(0)
    expect(receivedClosedBodies[0].max_tokens).toBe(32)
  })

  it('closedApiProvider rejects multi-candidate writes & invalid keys cleanly or falls back to allowed clarify', async () => {
    const sidecar = new MockSidecarStore()
    const noClarifySnapshot = sidecar.buildDecisionSnapshot({
      systemPrompt: 'Pick one key',
      userPrompt: 'Target doc-a',
      candidates: [
        { key: 'X', actionKind: 'mutate', label: 'Edit doc-a', targetId: 'doc-a' },
        { key: 'Y', actionKind: 'observe', label: 'Read doc-a', targetId: 'doc-a' },
      ],
    })

    const multiCandidateProvider = new ClosedApiProvider({
      baseUrl: 'https://closed.local',
      model: 'gpt-test',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'X and Y' } }],
      }), { status: 200 }),
    })
    await expect(multiCandidateProvider.propose(noClarifySnapshot)).rejects.toThrow(/multi_candidate_not_allowed/)

    const invalidKeyProvider = new ClosedApiProvider({
      baseUrl: 'https://closed.local',
      model: 'gpt-test',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: '{"candidateKey":"Z"}' } }],
      }), { status: 200 }),
    })
    await expect(invalidKeyProvider.propose(noClarifySnapshot)).rejects.toThrow(/invalid_candidate_key:Z/)

    const withClarifySnapshot = sidecar.buildDecisionSnapshot({
      systemPrompt: 'Pick one key',
      userPrompt: 'Target doc-a',
      candidates: [
        { key: 'X', actionKind: 'mutate', label: 'Edit doc-a', targetId: 'doc-a' },
        { key: 'C', actionKind: 'clarify', label: 'Ask user' },
      ],
    })
    const clarifyProposal = await invalidKeyProvider.propose(withClarifySnapshot)
    expect(clarifyProposal.candidateKey).toBe('C')
    expect(clarifyProposal.adapterActive).toBe(false)
    expect(clarifyProposal.fallbackReason).toContain('invalid_candidate_key:Z')

    const chatResult = await invalidKeyProvider.chat([{ role: 'user', content: 'hi' }])
    expect(chatResult).toEqual({ text: '{"candidateKey":"Z"}', adapterActive: false, hooksActive: 0 })
  })

  it('openLocalClient enables LoReFT only for eligible action_selection, disables during unique recovery & chat, and falls back on hook failure without replaying writes', async () => {
    const sidecar = new MockSidecarStore()
    const eligibleSnapshot = sidecar.buildDecisionSnapshot({
      systemPrompt: 'Choose key',
      userPrompt: 'Edit doc-a',
      candidates: [
        { key: 'X', actionKind: 'mutate', label: 'Write doc-a', targetId: 'doc-a' },
        { key: 'Y', actionKind: 'observe', label: 'Read doc-a', targetId: 'doc-a' },
      ],
    })

    expect(computeInterventionEligibility(eligibleSnapshot, 'loreft-v1', 'action_selection')).toEqual({
      enableIntervention: true,
      reason: 'eligible_action_selection',
    })
    expect(computeInterventionEligibility(eligibleSnapshot, 'loreft-v1', 'chat').enableIntervention).toBe(false)
    expect(computeInterventionEligibility(eligibleSnapshot, 'loreft-v1', 'compact').enableIntervention).toBe(false)

    const singleCandidateSnapshot = sidecar.buildDecisionSnapshot({
      systemPrompt: 'Choose key',
      userPrompt: 'Only one option',
      candidates: [
        { key: 'R', actionKind: 'get_receipt', label: 'Get receipt' },
      ],
    })
    expect(computeInterventionEligibility(singleCandidateSnapshot, 'loreft-v1', 'action_selection')).toEqual({
      enableIntervention: false,
      reason: 'fewer_than_two_legal_candidates',
    })

    // Simulate pending unknown operation: LoReFT must stay disabled even if >=2 keys passed
    sidecar.beginPendingOperation({ targetId: 'doc-a', snapshotId: 'snap-1', expectedVersion: 1 })
    const pendingUnknownSnapshot: DecisionInputSnapshot = {
      ...eligibleSnapshot,
      pending: sidecar.getActivePending(),
    }
    expect(computeInterventionEligibility(pendingUnknownSnapshot, 'loreft-v1', 'action_selection')).toEqual({
      enableIntervention: false,
      reason: 'pending_write_recovery_disables_hooks',
    })

    // Real local HTTP server verifying /v1/propose hook-failure fallback, /v1/chat, /v1/compact, /health
    const proposeRequests: Array<Record<string, unknown>> = []
    const server = await startTestServer(({ method, url, body }) => {
      if (method === 'GET' && url === '/health')
        return { json: { ok: true, gpu: 'mock' } }
      if (method === 'POST' && url === '/v1/chat')
        return { json: { text: 'hello', adapterActive: false, hooksActive: 0 } }
      if (method === 'POST' && url === '/v1/compact')
        return { json: { summary: 'compact summary', hooksActive: 0, adapterActive: false } }
      if (method === 'POST' && url === '/v1/propose') {
        proposeRequests.push(body)
        if (body.enableIntervention === true) {
          return {
            status: 422,
            json: {
              rejectedProfile: true,
              error: 'loreft_hook_mount_failed',
            },
          }
        }
        return {
          json: {
            candidateKey: 'Y',
            raw: 'Y',
            adapterActive: false,
            scores: { X: 0.2, Y: 0.8 },
          },
        }
      }
      return { status: 404, json: { error: 'not_found' } }
    })

    try {
      const client = new OpenLocalClient({
        baseUrl: server.baseUrl,
        adapterProfile: 'loreft-v1',
      })

      const dispatchSpy = vi.fn(async (): Promise<VerifiedExecutionReceipt> => ({
        dispatch: 'not_sent',
        outcome: 'verified',
        reasonCode: 'readback_ok',
        text: 'read ok',
      }))

      // Reset sidecar so action_selection has >=2 legal candidates and no pending lock
      const cleanSidecar = new MockSidecarStore()
      const orchestrator = new DualPathOrchestrator({
        sidecar: cleanSidecar,
        providers: { 'open-local': client },
        initialPath: 'open-local',
        dispatchCandidate: dispatchSpy,
      })

      const turn = await orchestrator.step({
        systemPrompt: 'Choose key',
        userPrompt: 'Select safe step',
        candidates: [
          { key: 'X', actionKind: 'mutate', label: 'Write doc-a', targetId: 'doc-a' },
          { key: 'Y', actionKind: 'observe', label: 'Read doc-a', targetId: 'doc-a' },
        ],
      })

      // Server was called twice: first with enableIntervention: true (hook failed), then once with false
      expect(proposeRequests).toHaveLength(2)
      expect(proposeRequests[0].enableIntervention).toBe(true)
      expect(proposeRequests[1].enableIntervention).toBe(false)
      expect(turn.firstProposal.candidateKey).toBe('Y')
      expect(turn.firstProposal.adapterActive).toBe(false)
      expect(turn.firstProposal.fallbackReason).toBe('loreft_hook_mount_failed')
      // MCP candidate dispatch ran only once (no write replay!)
      expect(dispatchSpy).toHaveBeenCalledTimes(1)

      const chatRes = await client.chat([{ role: 'user', content: 'hi' }])
      expect(chatRes).toEqual({ text: 'hello', adapterActive: false, hooksActive: 0 })

      const compactRes = await client.compact([{ seq: 1, text: 'step 1' }])
      expect(compactRes.summary).toBe('compact summary')
      expect(compactRes.hooksActive).toBe(0)

      const healthRes = await client.health()
      expect(healthRes.ok).toBe(true)
    }
    finally {
      await server.close()
    }
  })

  it('mid-task switchPath after a pending write disconnect runs host-deterministic get_receipt recovery with 0 LLM calls and preserves Obligation/Intent', async () => {
    const sidecar = new MockSidecarStore()
    const replayBuffer = new StratifiedReplayBuffer()

    const openProposeSpy = vi.fn(async () => ({
      path: 'open-local' as const,
      candidateKey: 'W',
      raw: 'W',
      adapterActive: true,
      adapterProfile: 'loreft-v1',
      latencyMs: 5,
    }))
    const closedProposeSpy = vi.fn(async () => ({
      path: 'closed-api' as const,
      candidateKey: 'R',
      raw: 'R',
      adapterActive: false,
      latencyMs: 5,
    }))

    const switchEvents: Array<{ from: string, to: string }> = []
    let dispatchCall = 0
    const dispatchCandidate = vi.fn(async (candidate: DecisionCandidate): Promise<VerifiedExecutionReceipt> => {
      dispatchCall += 1
      if (candidate.actionKind === 'mutate' && dispatchCall === 1) {
        throw new Error('MCP stream disconnected mid-write')
      }
      if (candidate.actionKind === 'get_receipt') {
        return {
          executionId: 'exec-99',
          snapshotId: 'snap-1',
          dispatch: 'sent',
          outcome: 'verified',
          reasonCode: 'receipt_recovered',
          text: 'Write exec-99 succeeded',
        }
      }
      throw new Error(`Unexpected candidate dispatch: ${candidate.key}`)
    })

    const orchestrator = new DualPathOrchestrator({
      sidecar,
      providers: {
        'open-local': { kind: 'open-local', propose: openProposeSpy },
        'closed-api': { kind: 'closed-api', propose: closedProposeSpy },
      },
      initialPath: 'open-local',
      replayBuffer,
      dispatchCandidate,
      windowId: 'W1',
      onSwitch: event => switchEvents.push({ from: event.from, to: event.to }),
    })

    // Turn 1: open-local selects mutate W, dispatch disconnects -> pending locked with outcome='unknown'
    const turn1 = await orchestrator.step({
      systemPrompt: 'Choose key',
      userPrompt: 'Update doc-a',
      candidates: [
        { key: 'W', actionKind: 'mutate', label: 'Write doc-a', targetId: 'doc-a' },
        { key: 'O', actionKind: 'observe', label: 'Observe doc-a', targetId: 'doc-a' },
      ],
    })

    expect(openProposeSpy).toHaveBeenCalledTimes(1)
    expect(turn1.receipt?.outcome).toBe('unknown')
    expect(turn1.receipt?.reasonCode).toBe('transport_error')
    expect(sidecar.getActivePending()?.dispatch).toBe('unknown')
    expect(sidecar.getActivePending()?.outcome).toBe('unknown')
    expect(sidecar.obligation.status).toBe('pending_verification')
    expect(sidecar.intent.targetId).toBe('doc-a')

    // Hot-switch mid-task to closed-api; Intent/Obligation/PendingOperation remain intact
    orchestrator.switchPath('closed-api')
    expect(orchestrator.getActivePath()).toBe('closed-api')
    expect(switchEvents).toEqual([{ from: 'open-local', to: 'closed-api' }])
    expect(sidecar.intent.targetId).toBe('doc-a')
    expect(sidecar.obligation.status).toBe('pending_verification')

    // Turn 2: unique recovery candidate R (get_receipt) -> host-deterministic with 0 LLM calls
    const turn2 = await orchestrator.step({
      systemPrompt: 'Recover pending write',
      userPrompt: 'Verify pending write',
      candidates: [
        { key: 'W', actionKind: 'mutate', label: 'Write doc-a', targetId: 'doc-a' },
        { key: 'R', actionKind: 'get_receipt', label: 'Get receipt' },
      ],
    })

    expect(openProposeSpy).toHaveBeenCalledTimes(1)
    expect(closedProposeSpy).toHaveBeenCalledTimes(0)
    expect(turn2.firstProposal.path).toBe('host-deterministic')
    expect(turn2.firstProposal.candidateKey).toBe('R')
    expect(turn2.hostHandling).toBe('deterministic_recovery')
    expect(turn2.dispatched).toBe(true)
    expect(turn2.receipt?.outcome).toBe('verified')
    expect(sidecar.obligation.status).toBe('verified')
    expect(sidecar.obligation.proofExecutionId).toBe('exec-99')
  })

  it('blocks wrong-target model proposal pre-dispatch (hostHandling="rejected"), executes 0 writes, and records accurate firstProposal', async () => {
    const sidecar = new MockSidecarStore({
      intent: { targetId: 'doc-a' },
      obligation: { targetId: 'doc-a' },
    })
    const replayBuffer = new StratifiedReplayBuffer()
    const dispatchSpy = vi.fn(async (): Promise<VerifiedExecutionReceipt> => ({
      dispatch: 'sent',
      outcome: 'verified',
      reasonCode: 'ok',
      text: 'should never run',
    }))

    const orchestrator = new DualPathOrchestrator({
      sidecar,
      providers: {
        'closed-api': {
          kind: 'closed-api',
          propose: async () => ({
            path: 'closed-api',
            candidateKey: 'WRONG',
            raw: '{"candidateKey":"WRONG"}',
            adapterActive: false,
            latencyMs: 12,
          }),
        },
      },
      initialPath: 'closed-api',
      replayBuffer,
      dispatchCandidate: dispatchSpy,
      windowId: 'W1',
    })

    const turn = await orchestrator.step({
      systemPrompt: 'Choose key',
      userPrompt: 'Update doc-a',
      candidates: [
        { key: 'RIGHT', actionKind: 'mutate', label: 'Write doc-a', targetId: 'doc-a' },
        { key: 'WRONG', actionKind: 'mutate', label: 'Write doc-b', targetId: 'doc-b' },
      ],
    })

    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(turn.dispatched).toBe(false)
    expect(turn.dispatchedCandidateKey).toBeUndefined()
    expect(turn.hostHandling).toBe('rejected')
    expect(turn.firstProposal.candidateKey).toBe('WRONG')
    expect(turn.firstProposal.path).toBe('closed-api')
    expect(sidecar.getActivePending()).toBeUndefined()

    const records = replayBuffer.getWindowRecords('W1')
    expect(records).toHaveLength(1)
    expect(records[0].hostHandling).toBe('rejected')
    expect(records[0].firstProposal.candidateKey).toBe('WRONG')
    expect(records[0].dispatchedCandidateKey).toBeUndefined()
  })

  it('stratifiedReplayBuffer rejects replayRatio < 0.5, excludes unverified claims, persists JSONL, and exports >= 50% stratified prior samples', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dual-path-replay-'))
    tempDirs.push(dir)
    const journalPath = join(dir, 'replay.jsonl')

    const buffer = new StratifiedReplayBuffer({ journalPath })

    const makeRecord = (
      turnSeq: number,
      outcome: 'verified' | 'unknown' | 'mismatch',
      hostHandling: 'pass' | 'rejected' = 'pass',
    ): TurnAttributionRecord => ({
      turnSeq,
      inputFingerprint: `fp-${turnSeq}`,
      path: 'open-local',
      firstProposal: {
        path: 'open-local',
        candidateKey: 'X',
        raw: 'X',
        adapterActive: true,
        latencyMs: 4,
      },
      hostHandling,
      dispatchedCandidateKey: hostHandling === 'rejected' ? undefined : 'X',
      receipt: hostHandling === 'rejected'
        ? undefined
        : {
            dispatch: 'sent',
            outcome,
            reasonCode: outcome,
            text: outcome,
          },
      recordedAt: '2026-12-18T18:10:00.000Z',
    })

    // W1: 2 verified + 1 unverified unknown + 1 rejected
    buffer.record(makeRecord(1, 'verified'), 'W1')
    buffer.record(makeRecord(2, 'unknown'), 'W1')
    buffer.record(makeRecord(3, 'verified'), 'W1')
    buffer.record(makeRecord(4, 'verified', 'rejected'), 'W1')

    // W2: 2 verified + 1 mismatch
    buffer.record(makeRecord(5, 'verified'), 'W2')
    buffer.record(makeRecord(6, 'mismatch'), 'W2')
    buffer.record(makeRecord(7, 'verified'), 'W2')

    const currentW3 = [
      makeRecord(8, 'verified'),
      makeRecord(9, 'verified'),
      makeRecord(10, 'verified'),
      makeRecord(11, 'verified'),
    ]

    expect(() =>
      buffer.exportContinualBatch({
        currentWindowId: 'W3',
        currentItems: currentW3,
        replayRatio: 0.49,
      }),
    ).toThrow(/replayRatio >= 0\.5/)

    const exported = buffer.exportContinualBatch({
      currentWindowId: 'W3',
      currentItems: currentW3,
      replayRatio: 0.5,
    })

    expect(exported.actualReplayRatio).toBeGreaterThanOrEqual(0.5)
    expect(exported.replayItems).toHaveLength(4)
    expect(exported.currentItems).toHaveLength(4)
    expect(exported.items).toHaveLength(8)
    // Stratified across both W1 and W2
    expect(exported.priorWindowCounts).toEqual({ W1: 2, W2: 2 })
    // Every replay item must be verified and non-rejected
    for (const item of exported.replayItems) {
      expect(item.hostHandling).not.toBe('rejected')
      expect(item.receipt?.outcome).toBe('verified')
    }

    // Verify JSONL persisted & reloads cleanly
    const lines = readFileSync(journalPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(7)

    const reloaded = new StratifiedReplayBuffer({ journalPath })
    expect(reloaded.getAllEntries()).toHaveLength(7)
    const reloadedExport = reloaded.exportContinualBatch({
      currentWindowId: 'W3',
      currentItems: currentW3,
      replayRatio: 0.5,
    })
    expect(reloadedExport.priorWindowCounts).toEqual({ W1: 2, W2: 2 })
  })
})
