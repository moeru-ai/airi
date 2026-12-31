import type { StratifiedReplayBuffer } from './replay-buffer'
import type {
  AppliedSummarySnapshot,
  DecisionCandidate,
  DecisionInputSnapshot,
  ModelPathKind,
  ModelPathProvider,
  ModelProposal,
  PendingOperation,
  SidecarHandling,
  StateRevision,
  TaskScope,
  TurnAttributionRecord,
  VerifiedExecutionReceipt,
} from './types'

import { errorMessageFrom } from '@moeru/std'

export interface SidecarStorePort {
  getScope: () => TaskScope
  getRevision: () => StateRevision
  getActivePending: () => PendingOperation | undefined
  buildDecisionSnapshot: (params: {
    systemPrompt: string
    userPrompt: string
    candidates: DecisionCandidate[]
    appliedSummary?: AppliedSummarySnapshot
  }) => DecisionInputSnapshot
  canExecuteCandidate: (snapshot: DecisionInputSnapshot, candidateKey: string) => {
    allowed: boolean
    handling: SidecarHandling
    reason?: string
  }
  beginPendingOperation: (params: { targetId: string, snapshotId: string, expectedVersion: number }) => PendingOperation
  settlePendingOperation: (receipt: VerifiedExecutionReceipt) => PendingOperation | undefined
}

export interface DualCompactorPort {
  getAppliedSummary: (params: {
    scope: TaskScope
    intentRevision: number
    preferenceRevision?: number
  }) => AppliedSummarySnapshot | undefined
}

export interface PathSwitchEvent {
  from: ModelPathKind
  to: ModelPathKind
  switchedAt: string
  scope: TaskScope
  revision: StateRevision
  pendingOperationSeq?: number
}

export interface DualPathOrchestratorOptions {
  sidecar: SidecarStorePort
  compactor?: DualCompactorPort
  providers: Partial<Record<ModelPathKind, ModelPathProvider>>
  initialPath: ModelPathKind
  replayBuffer?: StratifiedReplayBuffer
  dispatchCandidate: (
    candidate: DecisionCandidate,
    snapshot: DecisionInputSnapshot,
  ) => Promise<VerifiedExecutionReceipt>
  windowId?: string
  onSwitch?: (event: PathSwitchEvent) => void
}

export interface StepParams {
  systemPrompt: string
  userPrompt: string
  candidates: DecisionCandidate[]
  signal?: AbortSignal
}

export interface StepResult {
  turnSeq: number
  snapshot: DecisionInputSnapshot
  firstProposal: ModelProposal
  hostHandling: SidecarHandling
  dispatched: boolean
  dispatchedCandidateKey?: string
  receipt?: VerifiedExecutionReceipt
  reason?: string
  attributionRecord: TurnAttributionRecord
}

export class DualPathOrchestrator {
  private readonly sidecar: SidecarStorePort
  private readonly compactor?: DualCompactorPort
  private readonly providers: Partial<Record<ModelPathKind, ModelPathProvider>>
  private readonly replayBuffer?: StratifiedReplayBuffer
  private readonly dispatchCandidate: (
    candidate: DecisionCandidate,
    snapshot: DecisionInputSnapshot,
  ) => Promise<VerifiedExecutionReceipt>

  private readonly windowId: string
  private readonly onSwitch?: (event: PathSwitchEvent) => void
  private readonly switchHistory: PathSwitchEvent[] = []
  private activePath: ModelPathKind
  private turnSeq = 0

  constructor(options: DualPathOrchestratorOptions) {
    if (!options.providers[options.initialPath]) {
      throw new Error(`DualPathOrchestrator missing provider for initialPath "${options.initialPath}"`)
    }
    this.sidecar = options.sidecar
    this.compactor = options.compactor
    this.providers = options.providers
    this.activePath = options.initialPath
    this.replayBuffer = options.replayBuffer
    this.dispatchCandidate = options.dispatchCandidate
    this.windowId = options.windowId ?? 'default'
    this.onSwitch = options.onSwitch
  }

  getActivePath(): ModelPathKind {
    return this.activePath
  }

  getSwitchHistory(): PathSwitchEvent[] {
    return [...this.switchHistory]
  }

  switchPath(next: ModelPathKind): PathSwitchEvent {
    if (!this.providers[next]) {
      throw new Error(`Cannot switch path to "${next}": provider is not configured`)
    }

    const previous = this.activePath
    this.activePath = next

    const event: PathSwitchEvent = {
      from: previous,
      to: next,
      switchedAt: new Date().toISOString(),
      scope: this.sidecar.getScope(),
      revision: this.sidecar.getRevision(),
      pendingOperationSeq: this.sidecar.getActivePending()?.operationSeq,
    }
    this.switchHistory.push(event)
    this.onSwitch?.(event)
    return event
  }

  async step(params: StepParams): Promise<StepResult> {
    const scope = this.sidecar.getScope()
    const revision = this.sidecar.getRevision()
    const appliedSummary = this.compactor?.getAppliedSummary({
      scope,
      intentRevision: revision.intent,
      preferenceRevision: revision.preference,
    })

    const snapshot = this.sidecar.buildDecisionSnapshot({
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      candidates: params.candidates,
      appliedSummary,
    })

    const isPendingUnknown = Boolean(
      snapshot.pending
      && snapshot.pending.dispatch !== 'not_sent'
      && snapshot.pending.outcome === 'unknown',
    )
    const allowedCandidates = snapshot.candidates.filter(candidate =>
      snapshot.allowedKeys.includes(candidate.key),
    )
    const recoveryCandidates = allowedCandidates.filter(
      candidate => candidate.actionKind === 'get_receipt',
    )

    // Deterministic unique pending-write recovery shortcut: 0 LLM calls
    if (isPendingUnknown && recoveryCandidates.length <= 1 && allowedCandidates.length <= 1) {
      if (recoveryCandidates.length === 1) {
        const recoveryCandidate = recoveryCandidates[0]
        const firstProposal: ModelProposal = {
          path: 'host-deterministic',
          candidateKey: recoveryCandidate.key,
          raw: recoveryCandidate.key,
          adapterActive: false,
          latencyMs: 0,
        }

        let receipt: VerifiedExecutionReceipt
        try {
          receipt = await this.dispatchCandidate(recoveryCandidate, snapshot)
        }
        catch (error) {
          receipt = {
            snapshotId: snapshot.pending?.snapshotId,
            executionId: snapshot.pending?.executionId,
            dispatch: 'unknown',
            outcome: 'unknown',
            reasonCode: 'transport_error',
            text: errorMessageFrom(error) ?? String(error),
          }
        }
        this.sidecar.settlePendingOperation(receipt)

        return this.finalizeTurn({
          snapshot,
          firstProposal,
          hostHandling: 'deterministic_recovery',
          dispatched: true,
          dispatchedCandidateKey: recoveryCandidate.key,
          receipt,
        })
      }

      const emptyProposal: ModelProposal = {
        path: 'host-deterministic',
        candidateKey: '',
        raw: '',
        adapterActive: false,
        latencyMs: 0,
      }
      return this.finalizeTurn({
        snapshot,
        firstProposal: emptyProposal,
        hostHandling: 'rejected',
        dispatched: false,
        reason: 'pending_unknown_without_recovery_candidate',
      })
    }

    const provider = this.providers[this.activePath]
    if (!provider) {
      throw new Error(`No provider configured for active path "${this.activePath}"`)
    }

    const firstProposal = await provider.propose(snapshot, params.signal)
    const gate = this.sidecar.canExecuteCandidate(snapshot, firstProposal.candidateKey)
    const candidate = snapshot.candidates.find(item => item.key === firstProposal.candidateKey)

    if (!gate.allowed || !candidate) {
      return this.finalizeTurn({
        snapshot,
        firstProposal,
        hostHandling: 'rejected',
        dispatched: false,
        reason: gate.reason ?? `unknown_candidate:${firstProposal.candidateKey}`,
      })
    }

    const hostHandling = gate.handling
    let receipt: VerifiedExecutionReceipt

    if (candidate.actionKind === 'mutate') {
      const targetId = candidate.targetId ?? snapshot.target?.targetId ?? ''
      const snapshotId = snapshot.target?.snapshotId ?? snapshot.inputFingerprint
      const expectedVersion = snapshot.target?.expectedVersion ?? 0

      this.sidecar.beginPendingOperation({
        targetId,
        snapshotId,
        expectedVersion,
      })

      try {
        receipt = await this.dispatchCandidate(candidate, snapshot)
      }
      catch (error) {
        receipt = {
          snapshotId,
          dispatch: 'unknown',
          outcome: 'unknown',
          reasonCode: 'transport_error',
          text: errorMessageFrom(error) ?? String(error),
        }
      }
      this.sidecar.settlePendingOperation(receipt)
    }
    else {
      const settlePending = candidate.actionKind === 'get_receipt' || Boolean(this.sidecar.getActivePending())
      try {
        receipt = await this.dispatchCandidate(candidate, snapshot)
      }
      catch (error) {
        receipt = {
          snapshotId: snapshot.pending?.snapshotId ?? snapshot.target?.snapshotId,
          executionId: snapshot.pending?.executionId,
          dispatch: 'unknown',
          outcome: 'unknown',
          reasonCode: 'transport_error',
          text: errorMessageFrom(error) ?? String(error),
        }
      }
      if (settlePending)
        this.sidecar.settlePendingOperation(receipt)
    }

    return this.finalizeTurn({
      snapshot,
      firstProposal,
      hostHandling,
      dispatched: true,
      dispatchedCandidateKey: candidate.key,
      receipt,
      reason: gate.reason,
    })
  }

  private finalizeTurn(params: {
    snapshot: DecisionInputSnapshot
    firstProposal: ModelProposal
    hostHandling: SidecarHandling
    dispatched: boolean
    dispatchedCandidateKey?: string
    receipt?: VerifiedExecutionReceipt
    reason?: string
  }): StepResult {
    this.turnSeq += 1
    const attributionRecord: TurnAttributionRecord = {
      turnSeq: this.turnSeq,
      inputFingerprint: params.snapshot.inputFingerprint,
      path: params.firstProposal.path,
      firstProposal: params.firstProposal,
      hostHandling: params.hostHandling,
      dispatchedCandidateKey: params.dispatchedCandidateKey,
      receipt: params.receipt,
      recordedAt: new Date().toISOString(),
    }

    this.replayBuffer?.record(attributionRecord, this.windowId)

    return {
      turnSeq: this.turnSeq,
      snapshot: params.snapshot,
      firstProposal: params.firstProposal,
      hostHandling: params.hostHandling,
      dispatched: params.dispatched,
      dispatchedCandidateKey: params.dispatchedCandidateKey,
      receipt: params.receipt,
      reason: params.reason,
      attributionRecord,
    }
  }
}
