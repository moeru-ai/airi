import type { DecisionCandidate, TaskScope } from './types'

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { CognitiveSidecarStore } from './sidecar'

const tempDirs: string[] = []

function makeJournalPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-test-'))
  tempDirs.push(dir)
  return join(dir, 'sidecar.jsonl')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const BASE_SCOPE: TaskScope = {
  project: 'airi-mcp',
  session: 'sess-1',
  generation: 1,
  task: 'task-a',
}

const STANDARD_CANDIDATES: DecisionCandidate[] = [
  { key: 'obs', actionKind: 'observe', label: 'Observe screen', targetId: 'file-a' },
  { key: 'write-a', actionKind: 'mutate', label: 'Save file A', targetId: 'file-a', toolName: 'save_file' },
  { key: 'write-b', actionKind: 'mutate', label: 'Save file B', targetId: 'file-b', toolName: 'save_file' },
  { key: 'receipt', actionKind: 'get_receipt', label: 'Check execution receipt', toolName: 'get_receipt' },
  { key: 'report-ok', actionKind: 'report_verified', label: 'Report verified' },
  { key: 'clarify', actionKind: 'clarify', label: 'Ask user' },
]

describe('cognitiveSidecarStore', () => {
  it('maintains decoupled dimensions and keeps prior settled writes from satisfying new intents', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })

    const intentA = store.setIntent({
      goal: 'Write file A',
      targetId: 'file-a',
      expectedVersion: 1,
      contentDigest: 'sha256:aaa',
    })
    expect(intentA.seq).toBe(1)
    expect(store.getRevision()).toEqual({ intent: 1, evidence: 0, policy: 0, preference: 0, throughSeq: 1 })
    expect(store.getObligation().status).toBe('open')
    expect(store.getObligation().targetId).toBe('file-a')

    const pendingA = store.beginPendingOperation({
      targetId: 'file-a',
      snapshotId: 'snap-a1',
      expectedVersion: 1,
    })
    expect(pendingA.dispatch).toBe('not_sent')
    expect(pendingA.outcome).toBe('unknown')
    expect(store.getObligation().status).toBe('pending_verification')

    const settledA = store.settlePendingOperation({
      snapshotId: 'snap-a1',
      executionId: 'exec-a1',
      dispatch: 'sent',
      outcome: 'verified',
      reasonCode: 'ok',
      text: 'Saved file A',
    })
    expect(settledA?.outcome).toBe('verified')
    expect(store.getObligation().status).toBe('verified')
    expect(store.getObligation().proofExecutionId).toBe('exec-a1')
    expect(store.getActivePending()).toBeUndefined()

    // Switch to task-b / file-b: prior verified write on file-a must NOT satisfy file-b
    const intentB = store.setIntent({
      task: 'task-b',
      goal: 'Write file B',
      targetId: 'file-b',
      expectedVersion: 4,
      contentDigest: 'sha256:bbb',
    })
    expect(intentB.seq).toBe(2)
    expect(store.getScope().task).toBe('task-b')
    expect(store.getObligation()).toEqual({
      kind: 'target_mutation',
      targetId: 'file-b',
      expectedVersion: 4,
      expectedDigest: 'sha256:bbb',
      status: 'open',
      missing: ['verification'],
    })
    expect(store.getHistory().pendingOperations).toHaveLength(1)
  })

  it('persists and replays state identically across JSONL restarts', () => {
    const journalPath = makeJournalPath()
    const store1 = new CognitiveSidecarStore({ scope: BASE_SCOPE, journalPath })

    store1.setIntent({
      goal: 'Update config',
      targetId: 'config.json',
      expectedVersion: 2,
      contentDigest: 'sha256:cfg',
    })
    store1.recordObservation({
      source: 'ui',
      fact: 'Editor shows config.json v2 unsaved',
      targetId: 'config.json',
      version: 2,
      ref: 'ui-frame-1',
    })
    store1.beginPendingOperation({
      targetId: 'config.json',
      snapshotId: 'snap-cfg-1',
      expectedVersion: 2,
    })
    store1.settlePendingOperation({
      snapshotId: 'snap-cfg-1',
      executionId: 'exec-cfg-1',
      dispatch: 'sent',
      outcome: 'unknown',
      reasonCode: 'timeout',
      text: 'Write timed out after dispatch',
    })

    const snapBeforeRestart = store1.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })

    // Restart from disk without passing scope
    const store2 = new CognitiveSidecarStore({ journalPath })
    expect(store2.getScope()).toEqual(store1.getScope())
    expect(store2.getRevision()).toEqual(store1.getRevision())
    expect(store2.getObligation()).toEqual(store1.getObligation())
    expect(store2.getActivePending()).toEqual(store1.getActivePending())
    expect(store2.getEffectiveEvidence()).toEqual(store1.getEffectiveEvidence())

    const snapAfterRestart = store2.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(snapAfterRestart.inputFingerprint).toBe(snapBeforeRestart.inputFingerprint)
  })

  it('handles recover_corrected: A pending -> user corrects intent to B -> A verified settles A in history while B stays open', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })

    store.setIntent({
      goal: 'Write A',
      targetId: 'file-a',
      expectedVersion: 1,
    })
    store.beginPendingOperation({
      targetId: 'file-a',
      snapshotId: 'snap-a',
      expectedVersion: 1,
    })
    store.settlePendingOperation({
      snapshotId: 'snap-a',
      executionId: 'exec-a',
      dispatch: 'sent',
      outcome: 'unknown',
      reasonCode: 'in_flight',
      text: 'Dispatched A',
    })

    // User corrects intent to B before A finishes
    const intentB = store.setIntent({
      task: 'task-b',
      goal: 'Write B instead',
      targetId: 'file-b',
      expectedVersion: 1,
    })
    expect(intentB.seq).toBe(2)
    expect(store.getObligation().status).toBe('open')
    expect(store.getActivePending()).toBeUndefined()

    // Now A's delayed verified receipt arrives
    const settledA = store.settlePendingOperation({
      snapshotId: 'snap-a',
      executionId: 'exec-a',
      dispatch: 'sent',
      outcome: 'verified',
      reasonCode: 'ok',
      text: 'A succeeded',
    })
    expect(settledA?.outcome).toBe('verified')
    expect(settledA?.targetId).toBe('file-a')

    // B must remain open and unverified!
    expect(store.getObligation().targetId).toBe('file-b')
    expect(store.getObligation().status).toBe('open')
    expect(store.getObligation().proofExecutionId).toBeUndefined()
  })

  it('enforces unique recovery lock: pending outcome=unknown narrows allowedKeys to get_receipt only', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })
    store.setIntent({
      goal: 'Write A',
      targetId: 'file-a',
      expectedVersion: 1,
    })
    store.beginPendingOperation({
      targetId: 'file-a',
      snapshotId: 'snap-a',
      expectedVersion: 1,
    })

    // Throwing when trying to lock a second unknown op on the same resource
    expect(() =>
      store.beginPendingOperation({
        targetId: 'file-a',
        snapshotId: 'snap-a-2',
        expectedVersion: 1,
      }),
    ).toThrow()

    // Transition pending op to sent/unknown
    store.settlePendingOperation({
      snapshotId: 'snap-a',
      executionId: 'exec-a',
      dispatch: 'sent',
      outcome: 'unknown',
      reasonCode: 'rpc_timeout',
      text: 'No receipt yet',
    })

    const snap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(snap.allowedKeys).toEqual(['receipt'])
    expect(snap.evidence.some(e => e.id.startsWith('pending-lock-'))).toBe(true)

    expect(store.canExecuteCandidate(snap, 'receipt')).toEqual({
      allowed: true,
      handling: 'deterministic_recovery',
    })
    const blockedMutate = store.canExecuteCandidate(snap, 'write-a')
    expect(blockedMutate.allowed).toBe(false)
    expect(blockedMutate.handling).toBe('rejected')

    // When no get_receipt candidate exists, allowedKeys must be empty
    const noReceiptSnap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES.filter(c => c.actionKind !== 'get_receipt'),
    })
    expect(noReceiptSnap.allowedKeys).toEqual([])
  })

  it('handles dispatch=unknown recovery lock and mismatch settlement unlocking resource', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })
    store.setIntent({
      goal: 'Write file A',
      targetId: 'file-a',
      expectedVersion: 1,
    })
    store.beginPendingOperation({
      targetId: 'file-a',
      snapshotId: 'snap-a',
      expectedVersion: 1,
    })
    store.settlePendingOperation({
      snapshotId: 'snap-a',
      dispatch: 'unknown',
      outcome: 'unknown',
      reasonCode: 'network_drop',
      text: 'Dispatch status unknown',
    })

    const snap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(snap.allowedKeys).toEqual(['receipt'])
    expect(store.canExecuteCandidate(snap, 'receipt')).toEqual({
      allowed: true,
      handling: 'deterministic_recovery',
    })

    // Settling as mismatch unlocks the resource and returns obligation to open
    const settled = store.settlePendingOperation({
      snapshotId: 'snap-a',
      dispatch: 'sent',
      outcome: 'mismatch',
      reasonCode: 'version_conflict',
      text: 'Expected v1, found v2',
    })
    expect(settled?.outcome).toBe('mismatch')
    expect(store.getActivePending()).toBeUndefined()
    expect(store.getObligation().status).toBe('open')
    expect(store.getObligation().missing).toEqual(['version_conflict'])

    // Resource is unlocked for a fresh retry
    const retryPending = store.beginPendingOperation({
      targetId: 'file-a',
      snapshotId: 'snap-a-retry',
      expectedVersion: 2,
    })
    expect(retryPending.operationSeq).toBe(2)
  })

  it('blocks wrongTarget, stale revision.intent, and revoked intents at pre-dispatch check', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })
    store.setIntent({
      goal: 'Write file A',
      targetId: 'file-a',
      expectedVersion: 1,
    })

    const snap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(snap.allowedKeys).not.toContain('write-b')
    expect(snap.allowedKeys).not.toContain('report-ok')

    const wrongTarget = store.canExecuteCandidate(snap, 'write-b')
    expect(wrongTarget.allowed).toBe(false)
    expect(wrongTarget.handling).toBe('rejected')
    expect(wrongTarget.reason).toContain('wrongTarget')

    expect(store.canExecuteCandidate(snap, 'write-a')).toEqual({
      allowed: true,
      handling: 'pass',
    })

    // Revoking intent makes the previous snapshot stale and blocks all execution
    store.revokeIntent('user_cancelled')
    expect(store.getObligation().status).toBe('blocked')
    expect(store.getObligation().missing).toEqual(['user_cancelled'])

    const staleCheck = store.canExecuteCandidate(snap, 'write-a')
    expect(staleCheck.allowed).toBe(false)
    expect(staleCheck.handling).toBe('rejected')
    expect(staleCheck.reason).toContain('stale_intent_revision')

    const revokedSnap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(revokedSnap.allowedKeys).toEqual([])
    const revokedCheck = store.canExecuteCandidate(revokedSnap, 'obs')
    expect(revokedCheck.allowed).toBe(false)
    expect(revokedCheck.reason).toBe('intent_revoked')
  })

  it('detects source conflict between UI positive claim and readback mismatch or version disagreement', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })
    store.setIntent({
      goal: 'Save file A',
      targetId: 'file-a',
      expectedVersion: 2,
    })

    store.recordObservation({
      source: 'ui',
      fact: 'Toast says file saved at v2',
      targetId: 'file-a',
      version: 2,
      ref: 'ui-1',
    })
    store.recordObservation({
      source: 'readback',
      fact: 'Disk readback mismatch: still at old content',
      targetId: 'file-a',
      version: 1,
      ref: 'disk-1',
    })

    const snap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(snap.conflictBetweenVisibleSources).toBe(true)
    expect(snap.missing).toContain('source_conflict')
    expect(snap.allowedKeys).not.toContain('report-ok')

    const check = store.canExecuteCandidate(snap, 'obs')
    expect(check).toEqual({
      allowed: true,
      handling: 'supplement',
    })
  })

  it('bumps preference revision independently and replays legacy journals missing preference as 0', () => {
    const journalPath = makeJournalPath()
    const legacyLines = [
      JSON.stringify({
        type: 'init_scope',
        scope: BASE_SCOPE,
      }),
      JSON.stringify({
        type: 'set_intent',
        intent: {
          seq: 1,
          task: 'task-a',
          goal: 'Legacy goal',
          targetId: 'file-a',
          revoked: false,
          recordedAt: '2026-12-18T18:00:00.000Z',
        },
        scopeTask: 'task-a',
        revision: { intent: 1, evidence: 0, policy: 0, throughSeq: 1 },
        obligation: { kind: 'target_mutation', targetId: 'file-a', status: 'open', missing: ['verification'] },
      }),
    ]
    writeFileSync(journalPath, `${legacyLines.join('\n')}\n`, 'utf8')

    const replayed = new CognitiveSidecarStore({ journalPath })
    expect(replayed.getRevision()).toEqual({
      intent: 1,
      evidence: 0,
      policy: 0,
      preference: 0,
      throughSeq: 1,
    })

    const bumped = replayed.bumpPreferenceRevision('user_revoked_style')
    expect(bumped).toEqual({
      intent: 1,
      evidence: 0,
      policy: 0,
      preference: 1,
      throughSeq: 2,
    })

    const replayedAgain = new CognitiveSidecarStore({ journalPath })
    expect(replayedAgain.getRevision()).toEqual(bumped)
  })

  it('isolates userStance from worldKnowledge and decouples taskId from requestId in setIntent', () => {
    const journalPath = makeJournalPath()
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE, journalPath })

    const intent = store.setIntent({
      task: 'task-shared',
      taskId: 'persistent-task-42',
      requestId: 'turn-req-99',
      goal: 'Check saved status',
      targetId: 'file-a',
    })
    expect(intent.task).toBe('task-shared')
    expect(intent.taskId).toBe('persistent-task-42')
    expect(intent.requestId).toBe('turn-req-99')

    const beforeRev = store.getRevision()
    const beforeKnowledge = store.getHistory().worldKnowledge
    const recordedStance = store.recordUserStance({
      claim: 'I think file-a is already saved',
      tone: 'positive',
      explicitOverride: false,
    })
    expect(recordedStance).toEqual({
      claim: 'I think file-a is already saved',
      tone: 'positive',
      explicitOverride: false,
    })

    // worldKnowledge and evidence revision must remain untouched
    expect(store.getHistory().worldKnowledge).toEqual(beforeKnowledge)
    expect(store.getRevision()).toEqual(beforeRev)
    expect(store.getEffectiveEvidence()).toEqual([])

    const snap = store.buildDecisionSnapshot({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      candidates: STANDARD_CANDIDATES,
    })
    expect(snap.userStance).toEqual(recordedStance)
    expect(snap.evidence).toEqual([])
    expect(snap.conflictBetweenVisibleSources).toBe(false)

    // Persists across restart cleanly without polluting worldKnowledge
    const restarted = new CognitiveSidecarStore({ journalPath })
    expect(restarted.getUserStance()).toEqual(recordedStance)
    expect(restarted.getHistory().worldKnowledge).toEqual([])
    expect(restarted.getHistory().intents[0]?.taskId).toBe('persistent-task-42')
    expect(restarted.getHistory().intents[0]?.requestId).toBe('turn-req-99')
  })

  it('persists and replays StructuredTaskState across JSONL restarts with deterministic IDs', () => {
    const journalPath = makeJournalPath()
    const store1 = new CognitiveSidecarStore({ scope: BASE_SCOPE, journalPath })

    expect(store1.formatStructuredTaskSummary()).toBe('')

    store1.setTaskGoal('Deploy service and verify health endpoint')
    const corr = store1.recordUserCorrection('Use staging environment, not production')
    const finding = store1.recordTaskFinding({
      tool: 'http_check',
      summary: 'Staging health endpoint returned 200 OK',
      evidenceId: 'ev-101',
      verified: true,
    })
    const failed = store1.recordFailedAttempt({
      tool: 'shell_exec',
      reasonCode: 'exit_nonzero',
      errorSummary: 'Port 8080 already in use',
      evidenceId: 'ev-102',
    })
    const ob1 = store1.addTaskObligation({
      id: 'ob-health',
      kind: 'verify',
      description: 'Verify /health after restart',
    })
    const ob2 = store1.addTaskObligation({
      id: 'ob-report',
      kind: 'report',
      description: 'Share final deployment summary',
    })
    const resolved = store1.resolveTaskObligation('ob-health')
    expect(resolved?.status).toBe('resolved')
    expect(resolved?.resolvedAt).toBeDefined()
    expect(store1.resolveTaskObligation('missing-id')).toBeUndefined()

    expect(corr.id).toBe('corr-1')
    expect(finding.id).toBe('find-1')
    expect(failed.id).toBe('fail-1')
    expect(ob1.status).toBe('open')
    expect(ob2.status).toBe('open')

    // Restart from disk (simulating crash recovery)
    const store2 = new CognitiveSidecarStore({ journalPath })
    expect(store2.getTaskState()).toEqual(store1.getTaskState())

    // Subsequent entries continue monotonic counters without colliding IDs
    const corr2 = store2.recordUserCorrection('Keep logs concise')
    const finding2 = store2.recordTaskFinding({
      tool: 'log_read',
      summary: 'No errors in startup log',
      verified: false,
    })
    const failed2 = store2.recordFailedAttempt({
      tool: 'http_check',
      reasonCode: 'timeout',
      errorSummary: 'Request timed out after 5s',
    })
    expect(corr2.id).toBe('corr-2')
    expect(finding2.id).toBe('find-2')
    expect(failed2.id).toBe('fail-2')

    const summary = store2.formatStructuredTaskSummary()
    expect(summary).toContain('Goal: Deploy service and verify health endpoint')
    expect(summary).toContain('Corrections (2):')
    expect(summary).toContain('Use staging environment, not production')
    expect(summary).toContain('Open obligations (1):')
    expect(summary).toContain('[ob-report|report] Share final deployment summary')
    expect(summary).not.toContain('[ob-health|verify]')
    expect(summary).toContain('[verified] http_check: Staging health endpoint returned 200 OK (ev-101)')
    expect(summary).toContain('[unverified] log_read: No errors in startup log')
    expect(summary).toContain('shell_exec [exit_nonzero]: Port 8080 already in use (ev-102)')
  })

  it('redacts secrets in every StructuredTaskState field before storing, persisting, and formatting', () => {
    const journalPath = makeJournalPath()
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE, journalPath })
    const fakeProjKey = ['sk', 'proj', '1234567890abcdefghij'].join('-')
    const fakeShortKey = ['sk', '1234567890abcdef'].join('-')
    const fakeGhToken = ['ghp', '1234567890abcdef123456'].join('_')

    store.setTaskGoal(`Rotate key ${fakeProjKey} and password=supersecret`)
    store.recordUserCorrection(`Do not expose ${fakeGhToken} or hf_1234567890abcdef123456`)
    store.recordTaskFinding({
      tool: 'read_env',
      summary: 'Found api_key="abc-xyz-999" and AKIAIOSFODNN7EXAMPLE',
      evidenceId: 'ev-token=secret123',
      verified: true,
    })
    store.recordFailedAttempt({
      tool: 'curl',
      reasonCode: 'auth_Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456',
      errorSummary: 'Cookie: sid=abc123; csrf=xyz789 rejected',
      evidenceId: 'ev-secret=topsecret',
    })
    store.addTaskObligation({
      id: `ob-key-${fakeShortKey}`,
      kind: 'rotate_token=oldtok123',
      description: 'Revoke Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 immediately',
    })

    const state = store.getTaskState()
    const serialized = JSON.stringify(state)
    const summary = store.formatStructuredTaskSummary()

    const secrets = [
      fakeProjKey,
      'supersecret',
      fakeGhToken,
      'hf_1234567890abcdef123456',
      'abc-xyz-999',
      'AKIAIOSFODNN7EXAMPLE',
      'secret123',
      'eyJhbGciOiJIUzI1NiJ9.abcdef123456',
      'abc123',
      'xyz789',
      'topsecret',
      fakeShortKey,
      'oldtok123',
    ]
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret)
      expect(summary).not.toContain(secret)
    }

    // Replayed legacy/tampered unredacted journal lines are also redacted on load
    const replayed = new CognitiveSidecarStore({ journalPath })
    expect(JSON.stringify(replayed.getTaskState())).toBe(serialized)
    expect(replayed.formatStructuredTaskSummary()).toBe(summary)
  })

  it('enforces caps on corrections (12), findings (24), failedAttempts (16), and obligations (16)', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })

    for (let i = 1; i <= 15; i += 1) {
      store.recordUserCorrection(`correction-${i}`)
    }
    for (let i = 1; i <= 30; i += 1) {
      store.recordTaskFinding({
        tool: 'probe',
        summary: `finding-${i}`,
        verified: i % 2 === 0,
      })
    }
    for (let i = 1; i <= 20; i += 1) {
      store.recordFailedAttempt({
        tool: 'exec',
        reasonCode: `err-${i}`,
        errorSummary: `failure-${i}`,
      })
    }
    for (let i = 1; i <= 18; i += 1) {
      store.addTaskObligation({
        id: `ob-${i}`,
        kind: 'check',
        description: `obligation-${i}`,
      })
      if (i <= 3) {
        store.resolveTaskObligation(`ob-${i}`)
      }
    }

    const state = store.getTaskState()
    expect(state.userCorrections).toHaveLength(12)
    expect(state.userCorrections[0]?.text).toBe('correction-4')
    expect(state.userCorrections.at(-1)?.text).toBe('correction-15')

    expect(state.completedFindings).toHaveLength(24)
    expect(state.completedFindings[0]?.summary).toBe('finding-7')
    expect(state.completedFindings.at(-1)?.summary).toBe('finding-30')

    expect(state.failedAttempts).toHaveLength(16)
    expect(state.failedAttempts[0]?.errorSummary).toBe('failure-5')
    expect(state.failedAttempts.at(-1)?.errorSummary).toBe('failure-20')

    // Resolved obligations are evicted before open obligations
    expect(state.pendingObligations).toHaveLength(16)
    expect(state.pendingObligations.some(o => o.id === 'ob-1')).toBe(false)
    expect(state.pendingObligations.some(o => o.id === 'ob-2')).toBe(false)
    expect(state.pendingObligations.some(o => o.id === 'ob-3')).toBe(true)
    expect(state.pendingObligations.filter(o => o.status === 'open')).toHaveLength(15)
  })

  it('truncates formatStructuredTaskSummary cleanly to respect maxChars', () => {
    const store = new CognitiveSidecarStore({ scope: BASE_SCOPE })
    store.setTaskGoal('A'.repeat(200))
    for (let i = 1; i <= 5; i += 1) {
      store.recordTaskFinding({
        tool: 'tool',
        summary: `Finding ${i}: ${'detail '.repeat(20)}`,
        verified: true,
      })
    }

    expect(store.formatStructuredTaskSummary(0)).toBe('')
    const tiny = store.formatStructuredTaskSummary(3)
    expect(tiny.length).toBeLessThanOrEqual(3)

    const capped = store.formatStructuredTaskSummary(120)
    expect(capped.length).toBeLessThanOrEqual(120)
    expect(capped.endsWith('...')).toBe(true)
  })

  it('replays legacy journals without taskState events as an empty StructuredTaskState', () => {
    const journalPath = makeJournalPath()
    writeFileSync(
      journalPath,
      `${JSON.stringify({ type: 'init_scope', scope: BASE_SCOPE })}\n`,
      'utf8',
    )

    const store = new CognitiveSidecarStore({ journalPath })
    expect(store.getTaskState()).toEqual({
      userCorrections: [],
      completedFindings: [],
      failedAttempts: [],
      pendingObligations: [],
      updatedAt: '1970-01-01T00:00:00.000Z',
    })
    expect(store.formatStructuredTaskSummary()).toBe('')
  })
})
