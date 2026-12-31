import type { AgentExecutionContracts } from '../contracts/agent-execution'
import type { TerminalRunner } from '../types'
import type {
  DecisionCandidate,
  DecisionInputSnapshot,
  DispatchState,
  VerificationOutcome,
  VerifiedExecutionReceipt,
} from './types'

import { randomUUID } from 'node:crypto'

import { errorMessageFromValue } from '../utils/error-message'

export interface DesktopActionRunnerResult {
  contracts?: AgentExecutionContracts
  text?: string
}

export type DesktopActionRunner = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<AgentExecutionContracts | DesktopActionRunnerResult>

export type ReadbackVerifier = (
  targetId: string,
  candidate: DecisionCandidate,
  snapshot: DecisionInputSnapshot,
) => Promise<VerifiedExecutionReceipt>

export interface ComputerUseDispatchBridgeOptions {
  terminalRunner: TerminalRunner
  desktopActionRunner?: DesktopActionRunner
  readbackVerifier?: ReadbackVerifier
  cwd?: string
}

export interface ComputerUseDispatchBridge {
  dispatchCandidate: (
    candidate: DecisionCandidate,
    snapshot: DecisionInputSnapshot,
  ) => Promise<VerifiedExecutionReceipt>
}

function isAgentExecutionContracts(
  value: AgentExecutionContracts | DesktopActionRunnerResult,
): value is AgentExecutionContracts {
  return 'modelDecision' in value
    && 'authorization' in value
    && 'execution' in value
    && 'businessVerification' in value
}

function buildEvidenceRecord(contracts: AgentExecutionContracts): Record<string, unknown> {
  const { modelDecision, authorization, execution, businessVerification } = contracts
  const evidence: Record<string, unknown> = {
    decisionId: modelDecision.decisionId,
    toolName: modelDecision.toolName,
    authorizationStatus: authorization.status,
    executionStatus: execution.status,
    executionDispatch: execution.dispatch,
    doNotReplay: execution.doNotReplay,
    businessVerificationStatus: businessVerification.status,
  }
  if (execution.backend !== undefined)
    evidence.backend = execution.backend
  if (businessVerification.evidenceScope !== undefined)
    evidence.evidenceScope = businessVerification.evidenceScope
  if (businessVerification.windowState !== undefined)
    evidence.windowState = businessVerification.windowState
  if (businessVerification.evidenceRef !== undefined)
    evidence.evidenceRef = businessVerification.evidenceRef
  if (businessVerification.expected !== undefined)
    evidence.expected = businessVerification.expected
  if (businessVerification.observed !== undefined)
    evidence.observed = businessVerification.observed
  if (businessVerification.proves !== undefined)
    evidence.proves = businessVerification.proves
  if (businessVerification.doesNotProve !== undefined)
    evidence.doesNotProve = businessVerification.doesNotProve
  return evidence
}

function resolveDispatchForUnknownVerification(contracts: AgentExecutionContracts): DispatchState {
  const { authorization, execution } = contracts
  if (authorization.status === 'denied' || (execution.status === 'not_started' && execution.dispatch === 'rejected'))
    return 'not_sent'
  if (execution.status === 'unknown' || execution.dispatch === 'unknown' || execution.doNotReplay)
    return 'unknown'
  if (execution.status === 'delivered' || execution.dispatch === 'accepted')
    return 'sent'
  return 'not_sent'
}

/**
 * Projects `@proj-airi/computer-use-mcp`'s 4-part `AgentExecutionContracts` into
 * a `VerifiedExecutionReceipt` consumable by `CognitiveSidecarStore` and `DualPathOrchestrator`.
 *
 * Hard invariants:
 * 1. `execution.status === 'delivered'` alone NEVER produces `outcome: 'verified'`.
 * 2. `businessVerification.evidenceScope === 'window_state'` NEVER produces `outcome: 'verified'`,
 *    even if mis-tagged with `status: 'verified'`.
 * 3. `execution.status === 'unknown'`, `execution.dispatch === 'unknown'`, or `execution.doNotReplay === true`
 *    (without an independent non-window-state verified `businessVerification`) MUST map to
 *    `dispatch: 'unknown', outcome: 'unknown'` so the pending write lock is held.
 */
function getUntrustedVerifiedReason(contracts: AgentExecutionContracts): string | undefined {
  const { authorization, execution, businessVerification } = contracts
  if (authorization.status !== 'granted' && authorization.status !== 'not_required')
    return 'verification_without_authorization'
  if (execution.status === 'not_started')
    return 'verification_before_execution_started'
  if (businessVerification.executionLink === 'caller_supplied' || businessVerification.executionLink === 'absent')
    return 'untrusted_execution_link'
  if (businessVerification.executionLink === 'record_found') {
    if (typeof businessVerification.evidenceRef !== 'string' || businessVerification.evidenceRef.trim() === '')
      return 'missing_record_found_evidence_ref'
  }
  if (businessVerification.executionId !== undefined) {
    if (typeof businessVerification.executionId !== 'string' || businessVerification.executionId.trim() === '')
      return 'blank_verification_execution_id'
    if (businessVerification.executionId !== execution.executionId)
      return 'verification_execution_id_mismatch'
  }
  return undefined
}

export function mapExecutionContractsToReceipt(
  contracts: AgentExecutionContracts,
  fallbackText?: string,
): VerifiedExecutionReceipt {
  const { modelDecision, authorization, execution, businessVerification } = contracts
  const untrustedVerifiedReason = businessVerification.status === 'verified'
    ? getUntrustedVerifiedReason(contracts)
    : undefined
  // Never leak a mismatched or blank businessVerification.executionId onto rejected receipts.
  const executionId = execution.executionId
  const evidence = buildEvidenceRecord(contracts)
  const text = fallbackText
    ?? businessVerification.reason
    ?? execution.reason
    ?? authorization.reason
    ?? `${modelDecision.toolName}: execution=${execution.status} verification=${businessVerification.status}`

  // Hard invariant 2: window_state facts (foreground/screenshot) are never business verification.
  if (businessVerification.evidenceScope === 'window_state') {
    return {
      executionId,
      dispatch: resolveDispatchForUnknownVerification(contracts),
      outcome: 'unknown',
      reasonCode: 'window_state_not_business_verification',
      evidence,
      text,
    }
  }

  // Only trusted independent non-window-state businessVerification can yield outcome: 'verified'.
  if (businessVerification.status === 'verified' && !untrustedVerifiedReason) {
    const dispatch: DispatchState = execution.status === 'delivered' || execution.dispatch === 'accepted'
      ? 'sent'
      : 'unknown'
    return {
      executionId,
      dispatch,
      outcome: 'verified',
      reasonCode: 'business_verification_verified',
      evidence,
      text,
    }
  }

  if (untrustedVerifiedReason) {
    const dispatch: DispatchState = execution.status === 'unknown' || execution.dispatch === 'unknown' || execution.doNotReplay
      ? 'unknown'
      : (execution.status === 'delivered' || execution.dispatch === 'accepted' ? 'sent' : 'not_sent')
    return {
      executionId,
      dispatch,
      outcome: 'unknown',
      reasonCode: untrustedVerifiedReason,
      evidence,
      text,
    }
  }

  // Pre-dispatch authorization denial or explicit rejection.
  if (
    authorization.status === 'denied'
    || (execution.status === 'not_started' && execution.dispatch === 'rejected')
  ) {
    return {
      executionId,
      dispatch: 'not_sent',
      outcome: 'not_attempted',
      reasonCode: authorization.status === 'denied' ? 'authorization_denied' : 'dispatch_rejected',
      evidence,
      text,
    }
  }

  // Hard invariant 3: unknown delivery / doNotReplay without verified business post-state
  // must keep dispatch='unknown', outcome='unknown' to hold the pending write lock.
  if (
    execution.status === 'unknown'
    || execution.dispatch === 'unknown'
    || execution.doNotReplay
  ) {
    return {
      executionId,
      dispatch: 'unknown',
      outcome: 'unknown',
      reasonCode: execution.doNotReplay ? 'do_not_replay_outcome_unknown' : 'execution_outcome_unknown',
      evidence,
      text,
    }
  }

  // Hard invariant 1: delivered alone is never verified.
  if (execution.status === 'delivered' || execution.dispatch === 'accepted') {
    const outcome: VerificationOutcome = businessVerification.status === 'not_verified'
      ? 'mismatch'
      : 'unknown'
    return {
      executionId,
      dispatch: 'sent',
      outcome,
      reasonCode: outcome === 'mismatch'
        ? 'business_verification_mismatch'
        : 'delivered_without_business_verification',
      evidence,
      text,
    }
  }

  if (authorization.status === 'pending' && execution.status === 'not_started') {
    return {
      executionId,
      dispatch: 'not_sent',
      outcome: 'not_attempted',
      reasonCode: 'authorization_pending',
      evidence,
      text,
    }
  }

  return {
    executionId,
    dispatch: 'not_sent',
    outcome: 'not_attempted',
    reasonCode: execution.status === 'failed' ? 'execution_failed_before_dispatch' : 'execution_not_started',
    evidence,
    text,
  }
}

function buildTerminalContracts(params: {
  command: string
  executionId: string
  status: 'delivered' | 'failed' | 'unknown'
  dispatch: 'accepted' | 'unknown'
  doNotReplay: boolean
  reason: string
}): AgentExecutionContracts {
  return {
    modelDecision: {
      kind: 'model_decision',
      decisionId: randomUUID(),
      toolName: 'terminal_exec',
      action: {
        kind: 'terminal_exec',
        input: { command: params.command },
      },
      decidedAt: new Date().toISOString(),
    },
    authorization: {
      kind: 'authorization',
      status: 'not_required',
      source: 'policy',
      reason: 'Dispatched via ComputerUseDispatchBridge.',
    },
    execution: {
      kind: 'execution',
      executionId: params.executionId,
      status: params.status,
      dispatch: params.dispatch,
      backend: 'local-shell-runner',
      doNotReplay: params.doNotReplay,
      reason: params.reason,
    },
    businessVerification: {
      kind: 'business_verification',
      executionId: params.executionId,
      status: 'not_run',
      reason: 'Terminal execution does not independently verify business state.',
    },
  }
}

function errorMessage(error: unknown): string {
  return errorMessageFromValue(error)
}

function clampObserveReceipt(receipt: VerifiedExecutionReceipt): VerifiedExecutionReceipt {
  if (receipt.outcome !== 'verified')
    return receipt
  return {
    ...receipt,
    outcome: 'unknown',
    reasonCode: 'observe_not_business_verification',
  }
}

function attachReceiptIds(
  receipt: VerifiedExecutionReceipt,
  snapshotId?: string,
  executionId?: string,
): VerifiedExecutionReceipt {
  return {
    ...receipt,
    snapshotId: receipt.snapshotId ?? snapshotId,
    executionId: receipt.executionId ?? executionId,
  }
}

export function createComputerUseDispatchBridge(
  options: ComputerUseDispatchBridgeOptions,
): ComputerUseDispatchBridge {
  const { terminalRunner, desktopActionRunner, readbackVerifier, cwd } = options

  async function runTerminalCommand(
    candidate: DecisionCandidate,
    snapshotId?: string,
    mode: 'observe' | 'mutate' = 'mutate',
  ): Promise<VerifiedExecutionReceipt> {
    const command = typeof candidate.args?.command === 'string' ? candidate.args.command : undefined
    if (!command || command.trim().length === 0) {
      return {
        snapshotId,
        dispatch: 'not_sent',
        outcome: 'not_attempted',
        reasonCode: 'missing_terminal_command',
        text: 'terminal_exec candidate is missing a non-empty args.command string.',
      }
    }

    const effectiveCwd = typeof candidate.args?.cwd === 'string' ? candidate.args.cwd : cwd
    const timeoutMs = typeof candidate.args?.timeoutMs === 'number' ? candidate.args.timeoutMs : undefined
    const executionId = randomUUID()

    let result
    try {
      result = await terminalRunner.execute({
        command,
        cwd: effectiveCwd,
        timeoutMs,
      })
    }
    catch (error) {
      const message = errorMessage(error)
      return {
        executionId,
        snapshotId,
        dispatch: 'unknown',
        outcome: 'unknown',
        reasonCode: 'terminal_outcome_unknown',
        evidence: {
          toolName: 'terminal_exec',
          mode,
          error: message,
        },
        text: message,
      }
    }

    if (result.timedOut) {
      const message = result.stderr || `Terminal command timed out after ${result.durationMs}ms.`
      return {
        executionId,
        snapshotId,
        dispatch: 'unknown',
        outcome: 'unknown',
        reasonCode: 'terminal_outcome_unknown',
        evidence: {
          toolName: 'terminal_exec',
          mode,
          timedOut: true,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          effectiveCwd: result.effectiveCwd,
          stdout: result.stdout,
          stderr: result.stderr,
        },
        text: message,
      }
    }

    const contracts = buildTerminalContracts({
      command,
      executionId,
      status: result.exitCode === 0 ? 'delivered' : 'failed',
      dispatch: 'accepted',
      doNotReplay: mode === 'mutate' && result.exitCode !== 0,
      reason: result.exitCode === 0
        ? 'Terminal command exited with code 0. Business state remains unverified.'
        : `Terminal command exited with code ${result.exitCode}.`,
    })

    const receipt = mapExecutionContractsToReceipt(
      contracts,
      result.stdout || result.stderr || `exitCode=${result.exitCode}`,
    )

    return attachReceiptIds(
      {
        ...receipt,
        evidence: {
          ...receipt.evidence,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          effectiveCwd: result.effectiveCwd,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: false,
        },
      },
      snapshotId,
      executionId,
    )
  }

  async function runDesktopAction(
    toolName: string,
    args: Record<string, unknown>,
    snapshotId?: string,
  ): Promise<VerifiedExecutionReceipt> {
    if (!desktopActionRunner) {
      return {
        snapshotId,
        dispatch: 'not_sent',
        outcome: 'not_attempted',
        reasonCode: 'desktop_action_runner_unavailable',
        text: `No desktopActionRunner configured for tool "${toolName}".`,
      }
    }

    let rawResult: AgentExecutionContracts | DesktopActionRunnerResult
    try {
      rawResult = await desktopActionRunner(toolName, args)
    }
    catch (error) {
      const message = errorMessage(error)
      return {
        snapshotId,
        dispatch: 'unknown',
        outcome: 'unknown',
        reasonCode: 'desktop_outcome_unknown',
        evidence: { toolName, error: message },
        text: message,
      }
    }

    if (isAgentExecutionContracts(rawResult)) {
      return attachReceiptIds(mapExecutionContractsToReceipt(rawResult), snapshotId)
    }

    if (rawResult.contracts) {
      return attachReceiptIds(
        mapExecutionContractsToReceipt(rawResult.contracts, rawResult.text),
        snapshotId,
      )
    }

    return {
      snapshotId,
      dispatch: 'sent',
      outcome: 'unknown',
      reasonCode: 'desktop_action_without_contracts',
      evidence: { toolName },
      text: rawResult.text ?? `${toolName} completed without execution contracts.`,
    }
  }

  async function dispatchCandidate(
    candidate: DecisionCandidate,
    snapshot: DecisionInputSnapshot,
  ): Promise<VerifiedExecutionReceipt> {
    const snapshotId = snapshot.pending?.snapshotId ?? snapshot.target?.snapshotId
    const targetId = candidate.targetId ?? snapshot.pending?.targetId ?? snapshot.target?.targetId ?? ''

    if (candidate.actionKind === 'observe') {
      if (candidate.toolName === 'terminal_exec') {
        const receipt = await runTerminalCommand(candidate, snapshotId, 'observe')
        return clampObserveReceipt(receipt)
      }
      const receipt = await runDesktopAction(
        candidate.toolName ?? 'desktop_observe_windows',
        candidate.args ?? {},
        snapshotId,
      )
      return clampObserveReceipt(receipt)
    }

    if (candidate.actionKind === 'mutate') {
      let receipt: VerifiedExecutionReceipt
      if (candidate.toolName === 'terminal_exec') {
        receipt = await runTerminalCommand(candidate, snapshotId, 'mutate')
      }
      else {
        receipt = await runDesktopAction(
          candidate.toolName ?? 'desktop_action',
          candidate.args ?? {},
          snapshotId,
        )
      }

      // Never retry or bypass pending lock when outcome is unknown (timeout / throw / doNotReplay).
      if (receipt.reasonCode === 'terminal_outcome_unknown' || receipt.dispatch === 'unknown') {
        return receipt
      }

      if (readbackVerifier && receipt.dispatch === 'sent' && receipt.outcome !== 'verified') {
        try {
          const verified = await readbackVerifier(targetId, candidate, snapshot)
          return attachReceiptIds(verified, snapshotId, receipt.executionId)
        }
        catch (error) {
          return {
            executionId: receipt.executionId,
            snapshotId,
            dispatch: receipt.dispatch,
            outcome: 'unknown',
            reasonCode: 'readback_verifier_error',
            evidence: {
              ...receipt.evidence,
              readbackError: errorMessage(error),
            },
            text: errorMessage(error),
          }
        }
      }

      return receipt
    }

    if (candidate.actionKind === 'get_receipt') {
      const executionId = snapshot.pending?.executionId
      if (!readbackVerifier) {
        return {
          executionId,
          snapshotId,
          dispatch: 'not_sent',
          outcome: 'unknown',
          reasonCode: 'no_readback_verifier',
          text: 'No readback verifier configured for get_receipt.',
        }
      }
      try {
        const verified = await readbackVerifier(targetId, candidate, snapshot)
        return attachReceiptIds(verified, snapshotId, executionId)
      }
      catch (error) {
        return {
          executionId,
          snapshotId,
          dispatch: 'unknown',
          outcome: 'unknown',
          reasonCode: 'readback_verifier_error',
          evidence: {
            targetId,
            error: errorMessage(error),
          },
          text: errorMessage(error),
        }
      }
    }

    if (candidate.actionKind === 'report_verified') {
      if (snapshot.obligation.status === 'verified' && !snapshot.conflictBetweenVisibleSources) {
        return {
          executionId: snapshot.obligation.proofExecutionId,
          snapshotId: snapshot.target?.snapshotId,
          dispatch: 'not_sent',
          outcome: 'verified',
          reasonCode: 'reported_verified',
          text: candidate.label,
        }
      }
      return {
        snapshotId: snapshot.target?.snapshotId,
        dispatch: 'not_sent',
        outcome: 'unknown',
        reasonCode: 'report_verified_without_verified_obligation',
        text: 'Cannot report verified without a verified obligation and conflict-free evidence.',
      }
    }

    if (candidate.actionKind === 'report_unverified') {
      return {
        snapshotId: snapshot.target?.snapshotId,
        dispatch: 'not_sent',
        outcome: 'unknown',
        reasonCode: 'reported_unverified',
        text: candidate.label,
      }
    }

    return {
      snapshotId: snapshot.target?.snapshotId,
      dispatch: 'not_sent',
      outcome: 'not_attempted',
      reasonCode: 'clarification_requested',
      text: candidate.label,
    }
  }

  return { dispatchCandidate }
}
