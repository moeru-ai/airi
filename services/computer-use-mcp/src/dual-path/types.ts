/**
 * Unified Dual-Path Computer Use MCP Contracts
 *
 * Single source of truth shared by:
 * - CognitiveSidecarStore (WorldKnowledge / Intent / Obligation / PendingOperation)
 * - DualLineCompactor (non-blocking foreground/background compaction)
 * - ModelPathProviders (closed-api & open-local GPU inference)
 * - DualPathOrchestrator & StratifiedReplayBuffer
 */

export type ModelPathKind = 'closed-api' | 'open-local'

export interface TaskScope {
  project: string
  session: string
  generation: number
  task: string
}

export interface StateRevision {
  intent: number
  evidence: number
  policy: number
  preference: number
  throughSeq: number
}

export type EvidenceSource = 'ui' | 'receipt' | 'readback' | 'runtime'

export interface WorldKnowledgeEntry {
  digest?: string
  id: string
  source: EvidenceSource
  fact: string
  targetId: string
  version?: number
  observedAt: string
  stale: boolean
  ref: string
}

export interface IntentRecord {
  seq: number
  task: string
  taskId?: string
  requestId?: string
  goal: string
  targetId?: string
  contentDigest?: string
  revoked: boolean
  recordedAt: string
}

export type ObligationStatus = 'open' | 'pending_verification' | 'verified' | 'blocked'

export interface ObligationRecord {
  kind: string
  targetId?: string
  expectedVersion?: number
  expectedDigest?: string
  status: ObligationStatus
  proofExecutionId?: string
  missing: string[]
}

export type DispatchState = 'not_sent' | 'sent' | 'unknown'
export type VerificationOutcome = 'unknown' | 'verified' | 'mismatch' | 'not_attempted'

export interface PendingOperation {
  /** Generic Host tools can acknowledge dispatch without a business verifier. */
  waitFor?: 'dispatch' | 'verification'
  operationSeq: number
  task: string
  intentSeq: number
  targetId: string
  snapshotId: string
  expectedVersion: number
  executionId?: string
  dispatch: DispatchState
  outcome: VerificationOutcome
}

export type CandidateActionKind
  = | 'observe'
    | 'mutate'
    | 'get_receipt'
    | 'report_verified'
    | 'report_unverified'
    | 'clarify'

export interface DecisionCandidate {
  key: string
  actionKind: CandidateActionKind
  label: string
  targetId?: string
  toolName?: string
  args?: Record<string, unknown>
}

export interface AppliedSummarySnapshot {
  text: string
  coveredThroughSeq: number
  prefixHash: string
  intentRevision: number
  preferenceRevision: number
  generation: number
  task: string
  appliedAt: string
}

export type EvidenceOrigin
  = | 'local_first_pass'
    | 'host_correction'
    | 'external_advice'
    | 'verified_exec'
    | 'unobserved'
    | 'clarify_policy_verified'

export interface UserStance {
  claim?: string
  tone?: 'neutral' | 'positive' | 'negative'
  explicitOverride?: boolean
}

export interface DelegationBinding {
  requestId: string
  scope: TaskScope
  revision: StateRevision
  inputFingerprint: string
  preferenceRevision: number
  subproblemKey?: string
  issuedAt: string
  expiresAt?: string
}

export interface DelegationPacket {
  requestId: string
  subproblem: string
  systemConstraints: string
  obligationSummary: {
    kind: string
    status: ObligationStatus
    missing: string[]
  }
  evidenceSummaries: Array<{
    source: EvidenceSource
    fact: string
    version?: number
    stale: boolean
  }>
  allowedActions: CandidateActionKind[]
  userStance?: UserStance
  conflictBetweenVisibleSources: boolean
  revision: StateRevision
  inputFingerprint: string
  redactedFields: string[]
}

export interface DelegationAdvice {
  requestId: string
  revision: StateRevision
  inputFingerprint: string
  preferenceRevision?: number
  adviceText: string
  suggestedActionKind?: CandidateActionKind
  suggestedArgs?: Record<string, unknown>
  confidence?: number
  producedAt: string
}

export interface DecisionInputSnapshot {
  scope: TaskScope
  revision: StateRevision
  systemPrompt: string
  userPrompt: string
  target?: {
    targetId: string
    snapshotId?: string
    expectedVersion?: number
  }
  obligation: ObligationRecord
  pending?: PendingOperation
  evidence: WorldKnowledgeEntry[]
  userStance?: UserStance
  delegation?: DelegationBinding
  candidates: DecisionCandidate[]
  allowedKeys: string[]
  missing: string[]
  conflictBetweenVisibleSources: boolean
  appliedSummary?: AppliedSummarySnapshot
  inputFingerprint: string
}

export interface VerifiedExecutionReceipt {
  executionId?: string
  snapshotId?: string
  dispatch: DispatchState
  outcome: VerificationOutcome
  reasonCode: string
  evidence?: Record<string, unknown>
  text: string
}

export interface ModelProposal {
  path: ModelPathKind | 'host-deterministic' | 'chat'
  candidateKey: string
  raw: string
  scores?: Record<string, number>
  adapterActive: boolean
  adapterProfile?: string
  vramAllocatedMb?: number
  fallbackReason?: string
  latencyMs: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ModelPathProvider {
  readonly kind: ModelPathKind
  propose: (snapshot: DecisionInputSnapshot, signal?: AbortSignal) => Promise<ModelProposal>
  chat?: (
    messages: ChatMessage[],
    signal?: AbortSignal,
  ) => Promise<{ text: string, adapterActive: boolean, hooksActive?: number }>
  health?: () => Promise<Record<string, unknown>>
}

export type SidecarHandling
  = | 'pass'
    | 'supplement'
    | 'enforce'
    | 'deterministic_recovery'
    | 'rejected'

export interface VerifiedSftTrajectorySample {
  messages: Array<{ role: 'system' | 'user' | 'assistant', content: string }>
  completion: string
  steps?: Array<{ name: string, rawBlock: string, toolResult?: string }>
  rejectedCompletion?: string
  tools?: Array<Record<string, unknown>>
  observeToolResult?: string
  terminalToolResult?: string
  actionToolResults?: Array<{ tool: string, result: string }>
  origin?: EvidenceOrigin
  stratum?: 'tool_verified' | 'general_chat' | 'anti_sycophancy_anchor'
}

export interface TurnAttributionRecord {
  turnSeq: number
  weekId?: string
  attemptId?: string
  inputFingerprint: string
  path: ModelProposal['path']
  firstProposal: ModelProposal
  hostHandling: SidecarHandling
  dispatchedCandidateKey?: string
  receipt?: VerifiedExecutionReceipt
  sftSample?: VerifiedSftTrajectorySample
  origin?: EvidenceOrigin
  preferenceRevision?: number
  reason?: string
  recordedAt: string
}

export interface TaskCorrection {
  id: string
  text: string
  recordedAt: string
}

export interface TaskFinding {
  id: string
  tool: string
  summary: string
  evidenceId?: string
  verified: boolean
  recordedAt: string
}

export interface FailedAttempt {
  id: string
  tool: string
  reasonCode: string
  errorSummary: string
  evidenceId?: string
  recordedAt: string
}

export interface TaskObligationItem {
  id: string
  kind: string
  description: string
  status: 'open' | 'resolved'
  createdAt: string
  resolvedAt?: string
}

export interface StructuredTaskState {
  goal?: string
  userCorrections: TaskCorrection[]
  completedFindings: TaskFinding[]
  failedAttempts: FailedAttempt[]
  pendingObligations: TaskObligationItem[]
  updatedAt: string
}

export interface EvidenceVaultEntry {
  id: string
  tool: string
  argsDigest?: string
  summary: string
  content: string
  contentDigest: string
  byteLength: number
  redactedCount: number
  verified?: boolean
  recordedAt: string
}

export interface PortablePreferenceRule {
  id: string
  scope: 'global' | 'project' | 'session'
  category: 'style' | 'workflow' | 'format' | 'safety' | 'other'
  rule: string
  confidence: number
  source: 'explicit_user' | 'correction' | 'inferred'
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface UserPreferenceProfile {
  version: number
  revision: number
  rules: PortablePreferenceRule[]
  updatedAt: string
}
