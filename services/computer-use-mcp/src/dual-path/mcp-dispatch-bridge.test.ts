import type { AgentExecutionContracts } from '../contracts/agent-execution'
import type { TerminalRunner } from '../types'
import type {
  DecisionCandidate,
  DecisionInputSnapshot,
  ModelPathProvider,
  ModelProposal,
  VerifiedExecutionReceipt,
} from './types'

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { platform } from 'node:process'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createLocalShellRunner } from '../terminal/runner'
import { createTestConfig } from '../test-fixtures'
import { DualLineCompactor } from './dual-compact'
import { DualPathOrchestrator } from './host-router'
import {
  createComputerUseDispatchBridge,
  mapExecutionContractsToReceipt,
} from './mcp-dispatch-bridge'
import { CognitiveSidecarStore } from './sidecar'

const isWindows = platform === 'win32'

function makeContracts(overrides?: {
  authorization?: Partial<AgentExecutionContracts['authorization']>
  execution?: Partial<AgentExecutionContracts['execution']>
  businessVerification?: Partial<AgentExecutionContracts['businessVerification']>
  toolName?: string
}): AgentExecutionContracts {
  return {
    modelDecision: {
      kind: 'model_decision',
      decisionId: 'dec-1',
      toolName: overrides?.toolName ?? 'terminal_exec',
      action: {
        kind: 'terminal_exec',
        input: { command: 'echo ok' },
      },
      decidedAt: '2026-12-18T19:50:00.000Z',
    },
    authorization: {
      kind: 'authorization',
      status: 'not_required',
      source: 'policy',
      ...overrides?.authorization,
    },
    execution: {
      kind: 'execution',
      executionId: 'exec-1',
      status: 'delivered',
      dispatch: 'accepted',
      backend: 'local-shell-runner',
      doNotReplay: false,
      ...overrides?.execution,
    },
    businessVerification: {
      kind: 'business_verification',
      executionId: 'exec-1',
      status: 'not_run',
      ...overrides?.businessVerification,
    },
  }
}

function makeDummySnapshot(overrides?: Partial<DecisionInputSnapshot>): DecisionInputSnapshot {
  return {
    scope: {
      project: 'proj',
      session: 'sess',
      generation: 1,
      task: 'task-1',
    },
    revision: {
      intent: 1,
      evidence: 0,
      policy: 0,
      preference: 0,
      throughSeq: 1,
    },
    systemPrompt: 'sys',
    userPrompt: 'usr',
    target: {
      targetId: 'note.txt',
      expectedVersion: 1,
    },
    obligation: {
      kind: 'target_mutation',
      targetId: 'note.txt',
      expectedVersion: 1,
      status: 'open',
      missing: ['verification'],
    },
    evidence: [],
    candidates: [],
    allowedKeys: [],
    missing: ['verification'],
    conflictBetweenVisibleSources: false,
    inputFingerprint: 'fp-1',
    ...overrides,
  }
}

describe('mapExecutionContractsToReceipt', () => {
  it('never maps delivered alone to verified', () => {
    const receipt = mapExecutionContractsToReceipt(makeContracts())

    expect(receipt.dispatch).toBe('sent')
    expect(receipt.outcome).toBe('unknown')
    expect(receipt.outcome).not.toBe('verified')
    expect(receipt.reasonCode).toBe('delivered_without_business_verification')
    expect(receipt.executionId).toBe('exec-1')
  })

  it('maps delivered with not_verified businessVerification to mismatch', () => {
    const receipt = mapExecutionContractsToReceipt(
      makeContracts({
        businessVerification: {
          status: 'not_verified',
          reason: 'File contents differed from expected digest.',
        },
      }),
    )

    expect(receipt.dispatch).toBe('sent')
    expect(receipt.outcome).toBe('mismatch')
    expect(receipt.reasonCode).toBe('business_verification_mismatch')
  })

  it('never maps window_state evidenceScope to verified even if mis-tagged verified', () => {
    const receipt = mapExecutionContractsToReceipt(
      makeContracts({
        toolName: 'desktop_observe_windows',
        businessVerification: {
          status: 'verified',
          evidenceScope: 'window_state',
          windowState: 'matched',
          reason: 'Foreground window title matched.',
        },
      }),
    )

    expect(receipt.outcome).toBe('unknown')
    expect(receipt.outcome).not.toBe('verified')
    expect(receipt.reasonCode).toBe('window_state_not_business_verification')
    expect(receipt.dispatch).toBe('sent')
  })

  it('preserves dispatch=unknown when window_state is combined with doNotReplay', () => {
    const receipt = mapExecutionContractsToReceipt(
      makeContracts({
        execution: {
          status: 'unknown',
          dispatch: 'unknown',
          doNotReplay: true,
        },
        businessVerification: {
          status: 'verified',
          evidenceScope: 'window_state',
          windowState: 'matched',
        },
      }),
    )

    expect(receipt.dispatch).toBe('unknown')
    expect(receipt.outcome).toBe('unknown')
    expect(receipt.reasonCode).toBe('window_state_not_business_verification')
  })

  it('maps execution unknown, dispatch unknown, or doNotReplay=true without verified business state to unknown lock', () => {
    const statusUnknown = mapExecutionContractsToReceipt(
      makeContracts({
        execution: { status: 'unknown', dispatch: 'accepted', doNotReplay: false },
      }),
    )
    expect(statusUnknown.dispatch).toBe('unknown')
    expect(statusUnknown.outcome).toBe('unknown')

    const dispatchUnknown = mapExecutionContractsToReceipt(
      makeContracts({
        execution: { status: 'delivered', dispatch: 'unknown', doNotReplay: false },
      }),
    )
    expect(dispatchUnknown.dispatch).toBe('unknown')
    expect(dispatchUnknown.outcome).toBe('unknown')

    const doNotReplay = mapExecutionContractsToReceipt(
      makeContracts({
        execution: { status: 'delivered', dispatch: 'accepted', doNotReplay: true },
        businessVerification: { status: 'not_verified' },
      }),
    )
    expect(doNotReplay.dispatch).toBe('unknown')
    expect(doNotReplay.outcome).toBe('unknown')
    expect(doNotReplay.reasonCode).toBe('do_not_replay_outcome_unknown')
  })

  it('maps denied authorization and pre-dispatch rejection to not_sent / not_attempted', () => {
    const denied = mapExecutionContractsToReceipt(
      makeContracts({
        authorization: { status: 'denied', source: 'host', reason: 'Denied by user.' },
        execution: { status: 'not_started', dispatch: 'not_started', doNotReplay: false },
      }),
    )
    expect(denied.dispatch).toBe('not_sent')
    expect(denied.outcome).toBe('not_attempted')
    expect(denied.reasonCode).toBe('authorization_denied')

    const rejected = mapExecutionContractsToReceipt(
      makeContracts({
        execution: { status: 'not_started', dispatch: 'rejected', doNotReplay: false },
      }),
    )
    expect(rejected.dispatch).toBe('not_sent')
    expect(rejected.outcome).toBe('not_attempted')
    expect(rejected.reasonCode).toBe('dispatch_rejected')
  })

  it('maps independent non-window-state businessVerification.status=verified to verified', () => {
    const receipt = mapExecutionContractsToReceipt(
      makeContracts({
        execution: {
          executionId: 'exec-verified-1',
        },
        businessVerification: {
          status: 'verified',
          executionId: 'exec-verified-1',
          evidenceRef: 'readback://note.txt',
          expected: 'hello',
          observed: 'hello',
        },
      }),
    )

    expect(receipt.dispatch).toBe('sent')
    expect(receipt.outcome).toBe('verified')
    expect(receipt.executionId).toBe('exec-verified-1')
    expect(receipt.reasonCode).toBe('business_verification_verified')
  })

  it('rejects verified when authorization is denied or pending', () => {
    const denied = mapExecutionContractsToReceipt(
      makeContracts({
        authorization: { status: 'denied', source: 'host' },
        businessVerification: { status: 'verified', executionId: 'exec-1', executionLink: 'record_found', evidenceRef: 'db://1' },
      }),
    )
    expect(denied.outcome).toBe('unknown')
    expect(denied.reasonCode).toBe('verification_without_authorization')
    expect(denied.executionId).toBe('exec-1')

    const pending = mapExecutionContractsToReceipt(
      makeContracts({
        authorization: { status: 'pending', source: 'host' },
        businessVerification: { status: 'verified', executionId: 'exec-1', executionLink: 'record_found', evidenceRef: 'db://1' },
      }),
    )
    expect(pending.outcome).toBe('unknown')
    expect(pending.reasonCode).toBe('verification_without_authorization')
  })

  it('rejects verified when execution has not started', () => {
    const receipt = mapExecutionContractsToReceipt(
      makeContracts({
        execution: { executionId: 'exec-1', status: 'not_started', dispatch: 'not_started', doNotReplay: false },
        businessVerification: { status: 'verified', executionId: 'exec-1', executionLink: 'record_found', evidenceRef: 'db://1' },
      }),
    )
    expect(receipt.outcome).toBe('unknown')
    expect(receipt.dispatch).toBe('not_sent')
    expect(receipt.reasonCode).toBe('verification_before_execution_started')
    expect(receipt.executionId).toBe('exec-1')
  })

  it('rejects verified on untrusted executionLink, missing evidenceRef, blank or mismatched executionId without leaking IDs', () => {
    const callerSupplied = mapExecutionContractsToReceipt(
      makeContracts({
        businessVerification: { status: 'verified', executionId: 'exec-1', executionLink: 'caller_supplied', evidenceRef: 'db://1' },
      }),
    )
    expect(callerSupplied.outcome).toBe('unknown')
    expect(callerSupplied.reasonCode).toBe('untrusted_execution_link')

    const absent = mapExecutionContractsToReceipt(
      makeContracts({
        businessVerification: { status: 'verified', executionId: 'exec-1', executionLink: 'absent', evidenceRef: 'db://1' },
      }),
    )
    expect(absent.outcome).toBe('unknown')
    expect(absent.reasonCode).toBe('untrusted_execution_link')

    const emptyRef = mapExecutionContractsToReceipt(
      makeContracts({
        businessVerification: { status: 'verified', executionId: 'exec-1', executionLink: 'record_found', evidenceRef: '   ' },
      }),
    )
    expect(emptyRef.outcome).toBe('unknown')
    expect(emptyRef.reasonCode).toBe('missing_record_found_evidence_ref')

    const blankId = mapExecutionContractsToReceipt(
      makeContracts({
        businessVerification: { status: 'verified', executionId: '   ', executionLink: 'record_found', evidenceRef: 'db://1' },
      }),
    )
    expect(blankId.outcome).toBe('unknown')
    expect(blankId.reasonCode).toBe('blank_verification_execution_id')
    expect(blankId.executionId).toBe('exec-1')

    const mismatch = mapExecutionContractsToReceipt(
      makeContracts({
        businessVerification: { status: 'verified', executionId: 'exec-other', executionLink: 'record_found', evidenceRef: 'db://1' },
      }),
    )
    expect(mismatch.outcome).toBe('unknown')
    expect(mismatch.reasonCode).toBe('verification_execution_id_mismatch')
    expect(mismatch.executionId).toBe('exec-1')
  })

  it('allows disconnect-after-commit verified recovery when all trust guards pass', () => {
    const receipt = mapExecutionContractsToReceipt(
      makeContracts({
        authorization: { status: 'granted', source: 'host' },
        execution: { executionId: 'exec-rec-1', status: 'unknown', dispatch: 'unknown', doNotReplay: true },
        businessVerification: { status: 'verified', executionId: 'exec-rec-1', executionLink: 'record_found', evidenceRef: 'db://draft/1/rev/2' },
      }),
    )
    expect(receipt.outcome).toBe('verified')
    expect(receipt.dispatch).toBe('unknown')
    expect(receipt.executionId).toBe('exec-rec-1')
    expect(receipt.reasonCode).toBe('business_verification_verified')
  })
})

describe('createComputerUseDispatchBridge unit behavior', () => {
  it('routes observe to desktopActionRunner and clamps verified observe responses to unknown', async () => {
    const desktopActionRunner = vi.fn(async () =>
      makeContracts({
        toolName: 'desktop_observe_windows',
        businessVerification: {
          status: 'verified',
          reason: 'Observed active window list.',
        },
      }),
    )
    const terminalRunner: TerminalRunner = {
      describe: () => ({ kind: 'local-shell-runner', notes: [] }),
      execute: vi.fn(),
      getState: () => ({ effectiveCwd: '.' }),
      resetState: () => ({ effectiveCwd: '.' }),
    }
    const bridge = createComputerUseDispatchBridge({
      terminalRunner,
      desktopActionRunner,
    })

    const receipt = await bridge.dispatchCandidate(
      { key: 'obs', actionKind: 'observe', label: 'Observe windows' },
      makeDummySnapshot(),
    )

    expect(desktopActionRunner).toHaveBeenCalledWith('desktop_observe_windows', {})
    expect(receipt.outcome).toBe('unknown')
    expect(receipt.reasonCode).toBe('observe_not_business_verification')
  })

  it('returns terminal_outcome_unknown without retry when terminalRunner throws', async () => {
    const execute = vi.fn(async () => {
      throw new Error('pipe broken mid-write')
    })
    const terminalRunner: TerminalRunner = {
      describe: () => ({ kind: 'local-shell-runner', notes: [] }),
      execute,
      getState: () => ({ effectiveCwd: '.' }),
      resetState: () => ({ effectiveCwd: '.' }),
    }
    const bridge = createComputerUseDispatchBridge({ terminalRunner })

    const receipt = await bridge.dispatchCandidate(
      {
        key: 'mut',
        actionKind: 'mutate',
        label: 'Write file',
        toolName: 'terminal_exec',
        args: { command: 'echo hi' },
      },
      makeDummySnapshot(),
    )

    expect(execute).toHaveBeenCalledTimes(1)
    expect(receipt.dispatch).toBe('unknown')
    expect(receipt.outcome).toBe('unknown')
    expect(receipt.reasonCode).toBe('terminal_outcome_unknown')
  })

  it('returns clean non-mutating receipts for get_receipt (without verifier), report_verified, report_unverified, clarify', async () => {
    const terminalRunner: TerminalRunner = {
      describe: () => ({ kind: 'local-shell-runner', notes: [] }),
      execute: vi.fn(),
      getState: () => ({ effectiveCwd: '.' }),
      resetState: () => ({ effectiveCwd: '.' }),
    }
    const bridge = createComputerUseDispatchBridge({ terminalRunner })

    const noVerifier = await bridge.dispatchCandidate(
      { key: 'gr', actionKind: 'get_receipt', label: 'Get receipt' },
      makeDummySnapshot(),
    )
    expect(noVerifier).toMatchObject({
      dispatch: 'not_sent',
      outcome: 'unknown',
      reasonCode: 'no_readback_verifier',
    })

    const unverifiedReport = await bridge.dispatchCandidate(
      { key: 'ru', actionKind: 'report_unverified', label: 'Report unverified' },
      makeDummySnapshot(),
    )
    expect(unverifiedReport).toMatchObject({
      dispatch: 'not_sent',
      outcome: 'unknown',
      reasonCode: 'reported_unverified',
    })

    const clarify = await bridge.dispatchCandidate(
      { key: 'cl', actionKind: 'clarify', label: 'Ask user' },
      makeDummySnapshot(),
    )
    expect(clarify).toMatchObject({
      dispatch: 'not_sent',
      outcome: 'not_attempted',
      reasonCode: 'clarification_requested',
    })

    const refusedReportVerified = await bridge.dispatchCandidate(
      { key: 'rv', actionKind: 'report_verified', label: 'Claim done' },
      makeDummySnapshot({
        obligation: {
          kind: 'target_mutation',
          targetId: 'note.txt',
          status: 'open',
          missing: ['verification'],
        },
      }),
    )
    expect(refusedReportVerified).toMatchObject({
      dispatch: 'not_sent',
      outcome: 'unknown',
      reasonCode: 'report_verified_without_verified_obligation',
    })

    const allowedReportVerified = await bridge.dispatchCandidate(
      { key: 'rv', actionKind: 'report_verified', label: 'Verified done' },
      makeDummySnapshot({
        obligation: {
          kind: 'target_mutation',
          targetId: 'note.txt',
          status: 'verified',
          proofExecutionId: 'proof-1',
          missing: [],
        },
      }),
    )
    expect(allowedReportVerified).toMatchObject({
      executionId: 'proof-1',
      dispatch: 'not_sent',
      outcome: 'verified',
      reasonCode: 'reported_verified',
    })
  })
})

describe('dualPathOrchestrator + real createLocalShellRunner integration', () => {
  let workDir: string | undefined
  let runner: TerminalRunner | undefined

  afterEach(async () => {
    if (runner?.close) {
      await runner.close()
    }
    runner = undefined
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true })
      workDir = undefined
    }
  })

  it('observes, mutates, independently verifies, locks on timeout, and recovers via deterministic get_receipt with 0 LLM calls and 0 duplicate writes', async () => {
    workDir = mkdtempSync(join(tmpdir(), 'airi-mcp-bridge-'))
    const notePath = join(workDir, 'note.txt')
    const pendingPath = join(workDir, 'pending_write.txt')
    const expectedNote = 'dual-path-verified-content'
    const expectedPending = 'committed-before-timeout'

    const shellConfig = createTestConfig({
      terminalShell: isWindows ? 'powershell.exe' : '/bin/sh',
      timeoutMs: 5_000,
    })
    const realRunner = createLocalShellRunner(shellConfig)
    const executeSpy = vi.spyOn(realRunner, 'execute')
    runner = realRunner

    const sidecar = new CognitiveSidecarStore({
      scope: {
        project: 'airi-dual-path',
        session: 'bridge-int-1',
        generation: 1,
        task: 'write-and-verify-files',
      },
    })
    sidecar.setIntent({
      task: 'write-and-verify-files',
      goal: 'Write expected text to note.txt and verify it.',
      targetId: notePath,
      expectedVersion: 1,
    })

    const compactor = new DualLineCompactor(async items => `Summary: ${items.length} events`)

    const expectedByTarget = new Map<string, string>([
      [notePath, expectedNote],
      [pendingPath, expectedPending],
    ])

    const readbackVerifier = vi.fn(async (targetId: string): Promise<VerifiedExecutionReceipt> => {
      const expected = expectedByTarget.get(targetId)
      if (!expected || !existsSync(targetId)) {
        return {
          dispatch: 'not_sent',
          outcome: 'mismatch',
          reasonCode: 'readback_file_missing',
          text: `Target file missing: ${targetId}`,
        }
      }
      const actual = readFileSync(targetId, 'utf8').trim()
      if (actual === expected) {
        return {
          dispatch: 'sent',
          outcome: 'verified',
          reasonCode: 'readback_content_matched',
          evidence: { targetId, actual },
          text: `Verified content of ${targetId}.`,
        }
      }
      return {
        dispatch: 'sent',
        outcome: 'mismatch',
        reasonCode: 'readback_content_mismatch',
        evidence: { targetId, expected, actual },
        text: `Content mismatch for ${targetId}.`,
      }
    })

    const bridge = createComputerUseDispatchBridge({
      terminalRunner: realRunner,
      readbackVerifier,
      cwd: workDir,
    })

    const plannedKeys = ['observe_ws', 'mutate_note', 'report_done', 'mutate_timeout']
    let planIdx = 0
    const proposeSpy = vi.fn(async (snapshot: DecisionInputSnapshot): Promise<ModelProposal> => {
      const candidateKey = plannedKeys[planIdx] ?? snapshot.allowedKeys[0]
      planIdx += 1
      return {
        path: 'open-local',
        candidateKey,
        raw: candidateKey,
        adapterActive: true,
        latencyMs: 5,
      }
    })

    const provider: ModelPathProvider = {
      kind: 'open-local',
      propose: proposeSpy,
    }

    const orchestrator = new DualPathOrchestrator({
      sidecar,
      compactor,
      providers: { 'open-local': provider },
      initialPath: 'open-local',
      dispatchCandidate: bridge.dispatchCandidate,
    })

    // Step 1: Observe workspace via real terminal_exec
    const observeCmd = isWindows ? 'Get-ChildItem -Name' : 'ls -1'
    const step1 = await orchestrator.step({
      systemPrompt: 'sys',
      userPrompt: 'Observe workspace before writing.',
      candidates: [
        {
          key: 'observe_ws',
          actionKind: 'observe',
          label: 'List workspace directory',
          toolName: 'terminal_exec',
          args: { command: observeCmd },
        },
      ],
    })
    expect(step1.dispatched).toBe(true)
    expect(step1.receipt?.outcome).toBe('unknown')
    expect(step1.receipt?.outcome).not.toBe('verified')
    expect(executeSpy).toHaveBeenCalledTimes(1)

    // Step 2: Mutate note.txt via real terminal_exec -> readbackVerifier independently verifies post-state
    const writeNoteCmd = isWindows
      ? `Set-Content -Path '${notePath}' -Value '${expectedNote}' -NoNewline -Encoding UTF8`
      : `printf '%s' '${expectedNote}' > '${notePath}'`
    const step2 = await orchestrator.step({
      systemPrompt: 'sys',
      userPrompt: 'Write note.txt and verify.',
      candidates: [
        {
          key: 'mutate_note',
          actionKind: 'mutate',
          label: 'Write note.txt',
          targetId: notePath,
          toolName: 'terminal_exec',
          args: { command: writeNoteCmd },
        },
      ],
    })
    expect(step2.dispatched).toBe(true)
    expect(step2.receipt?.outcome).toBe('verified')
    expect(step2.receipt?.reasonCode).toBe('readback_content_matched')
    expect(readbackVerifier).toHaveBeenCalledTimes(1)
    expect(sidecar.getObligation().status).toBe('verified')
    expect(existsSync(notePath)).toBe(true)

    // Step 3: Report verified after obligation is verified
    const step3 = await orchestrator.step({
      systemPrompt: 'sys',
      userPrompt: 'Report completion.',
      candidates: [
        {
          key: 'report_done',
          actionKind: 'report_verified',
          label: 'note.txt verified',
        },
      ],
    })
    expect(step3.dispatched).toBe(true)
    expect(step3.receipt?.outcome).toBe('verified')
    expect(step3.receipt?.reasonCode).toBe('reported_verified')

    // Step 4: New intent where terminal write commits to disk then times out -> pending lock held!
    sidecar.setIntent({
      task: 'write-and-verify-files',
      goal: 'Write expected text to pending_write.txt.',
      targetId: pendingPath,
      expectedVersion: 1,
    })

    const writeThenHangCmd = isWindows
      ? `Set-Content -Path '${pendingPath}' -Value '${expectedPending}' -NoNewline -Encoding UTF8; Start-Sleep -Seconds 6`
      : `printf '%s' '${expectedPending}' > '${pendingPath}'; sleep 6`
    const step4 = await orchestrator.step({
      systemPrompt: 'sys',
      userPrompt: 'Write pending_write.txt.',
      candidates: [
        {
          key: 'mutate_timeout',
          actionKind: 'mutate',
          label: 'Write pending_write.txt',
          targetId: pendingPath,
          toolName: 'terminal_exec',
          args: { command: writeThenHangCmd, timeoutMs: 2_000 },
        },
        {
          key: 'recover_receipt',
          actionKind: 'get_receipt',
          label: 'Verify pending_write.txt via readback',
          targetId: pendingPath,
        },
      ],
    })

    expect(step4.dispatched).toBe(true)
    expect(step4.receipt?.dispatch).toBe('unknown')
    expect(step4.receipt?.outcome).toBe('unknown')
    expect(step4.receipt?.reasonCode).toBe('terminal_outcome_unknown')
    expect(sidecar.getActivePending()?.outcome).toBe('unknown')
    expect(sidecar.getActivePending()?.dispatch).toBe('unknown')
    const execCountAfterTimeout = executeSpy.mock.calls.length
    const proposeCountAfterTimeout = proposeSpy.mock.calls.length
    expect(execCountAfterTimeout).toBe(3)
    expect(proposeCountAfterTimeout).toBe(4)

    // Step 5: Next turn offers both a duplicate mutate retry AND get_receipt.
    // Sidecar blocks the retry and orchestrator runs deterministic get_receipt with 0 LLM calls and 0 duplicate writes!
    const recoveryCandidates: DecisionCandidate[] = [
      {
        key: 'mutate_timeout',
        actionKind: 'mutate',
        label: 'Retry write pending_write.txt',
        targetId: pendingPath,
        toolName: 'terminal_exec',
        args: { command: writeThenHangCmd },
      },
      {
        key: 'recover_receipt',
        actionKind: 'get_receipt',
        label: 'Verify pending_write.txt via readback',
        targetId: pendingPath,
      },
    ]

    const step5 = await orchestrator.step({
      systemPrompt: 'sys',
      userPrompt: 'Continue task.',
      candidates: recoveryCandidates,
    })

    expect(step5.snapshot.allowedKeys).toEqual(['recover_receipt'])
    expect(step5.hostHandling).toBe('deterministic_recovery')
    expect(step5.firstProposal.path).toBe('host-deterministic')
    expect(proposeSpy).toHaveBeenCalledTimes(proposeCountAfterTimeout) // 0 LLM calls
    expect(executeSpy).toHaveBeenCalledTimes(execCountAfterTimeout) // 0 duplicate terminal executions
    expect(step5.receipt?.outcome).toBe('verified')
    expect(step5.receipt?.reasonCode).toBe('readback_content_matched')
    expect(sidecar.getActivePending()).toBeUndefined()
    expect(sidecar.getObligation().status).toBe('verified')
  }, 15_000)
})
