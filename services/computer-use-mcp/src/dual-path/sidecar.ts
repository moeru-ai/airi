import type {
  AppliedSummarySnapshot,
  DecisionCandidate,
  DecisionInputSnapshot,
  DelegationBinding,
  FailedAttempt,
  IntentRecord,
  ObligationRecord,
  PendingOperation,
  SidecarHandling,
  StateRevision,
  StructuredTaskState,
  TaskCorrection,
  TaskFinding,
  TaskObligationItem,
  TaskScope,
  UserStance,
  VerifiedExecutionReceipt,
  WorldKnowledgeEntry,
} from './types'

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { redactText } from './redact'

type SidecarJournalEvent
  = | {
    type: 'init_scope'
    scope: TaskScope
  }
  | {
    type: 'set_intent'
    intent: IntentRecord
    scopeTask: string
    revision: StateRevision
    obligation: ObligationRecord
  }
  | {
    type: 'revoke_intent'
    reason?: string
    revision: StateRevision
    obligation: ObligationRecord
  }
  | {
    type: 'bump_preference'
    reason?: string
    revision: StateRevision
  }
  | {
    type: 'record_user_stance'
    stance: UserStance
    recordedAt: string
  }
  | {
    type: 'record_observation'
    entry: WorldKnowledgeEntry
    revision: StateRevision
  }
  | {
    type: 'begin_pending'
    pending: PendingOperation
    startedAt: string
    obligation: ObligationRecord
  }
  | {
    type: 'settle_pending'
    operationSeq: number
    receipt: VerifiedExecutionReceipt
    pending: PendingOperation
    obligation: ObligationRecord
  }
  | {
    type: 'set_task_goal'
    goal: string
    updatedAt: string
  }
  | {
    type: 'record_user_correction'
    correction: TaskCorrection
    updatedAt: string
  }
  | {
    type: 'record_task_finding'
    finding: TaskFinding
    updatedAt: string
  }
  | {
    type: 'record_failed_attempt'
    attempt: FailedAttempt
    updatedAt: string
  }
  | {
    type: 'add_task_obligation'
    obligation: TaskObligationItem
    updatedAt: string
  }
  | {
    type: 'resolve_task_obligation'
    id: string
    resolvedAt: string
  }

const MAX_TASK_CORRECTIONS = 12
const MAX_TASK_FINDINGS = 24
const MAX_FAILED_ATTEMPTS = 16
const MAX_TASK_OBLIGATIONS = 16
const DEFAULT_TASK_SUMMARY_MAX_CHARS = 1600
const INITIAL_TASK_STATE_UPDATED_AT = new Date(0).toISOString()

function createEmptyTaskState(): StructuredTaskState {
  return {
    userCorrections: [],
    completedFindings: [],
    failedAttempts: [],
    pendingObligations: [],
    updatedAt: INITIAL_TASK_STATE_UPDATED_AT,
  }
}

function cloneTaskCorrection(item: TaskCorrection): TaskCorrection {
  return { ...item }
}

function cloneTaskFinding(item: TaskFinding): TaskFinding {
  return { ...item }
}

function cloneFailedAttempt(item: FailedAttempt): FailedAttempt {
  return { ...item }
}

function cloneTaskObligation(item: TaskObligationItem): TaskObligationItem {
  return { ...item }
}

function cloneTaskState(state: StructuredTaskState): StructuredTaskState {
  return {
    ...(state.goal !== undefined ? { goal: state.goal } : {}),
    userCorrections: state.userCorrections.map(cloneTaskCorrection),
    completedFindings: state.completedFindings.map(cloneTaskFinding),
    failedAttempts: state.failedAttempts.map(cloneFailedAttempt),
    pendingObligations: state.pendingObligations.map(cloneTaskObligation),
    updatedAt: state.updatedAt,
  }
}

function sanitizeText(value: string): string {
  return redactText(value).value
}

function compactLine(value: string, maxLen = 220): string {
  const redacted = sanitizeText(value).replace(/\s+/g, ' ').trim()
  if (redacted.length <= maxLen) {
    return redacted
  }
  return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`
}

function parseCounterSuffix(id: string, prefix: string): number {
  if (!id.startsWith(prefix)) {
    return 0
  }
  const parsed = Number.parseInt(id.slice(prefix.length), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function upsertCappedObligation(
  list: TaskObligationItem[],
  item: TaskObligationItem,
): void {
  const existingIdx = list.findIndex(entry => entry.id === item.id)
  if (existingIdx >= 0) {
    list[existingIdx] = item
    return
  }
  list.push(item)
  while (list.length > MAX_TASK_OBLIGATIONS) {
    const resolvedIdx = list.findIndex(entry => entry.status === 'resolved')
    if (resolvedIdx >= 0) {
      list.splice(resolvedIdx, 1)
    }
    else {
      list.shift()
    }
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue)
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry)
      }
    }
    return sorted
  }
  return value
}

function sha256Canonical(value: unknown): string {
  const json = JSON.stringify(canonicalizeValue(value))
  return createHash('sha256').update(json).digest('hex')
}

function cloneScope(scope: TaskScope): TaskScope {
  return { ...scope }
}

function cloneRevision(
  revision: Partial<StateRevision> & Pick<StateRevision, 'intent' | 'evidence' | 'policy' | 'throughSeq'>,
): StateRevision {
  return {
    intent: revision.intent,
    evidence: revision.evidence,
    policy: revision.policy,
    preference: typeof revision.preference === 'number' ? revision.preference : 0,
    throughSeq: revision.throughSeq,
  }
}

function cloneUserStance(stance: UserStance): UserStance {
  return {
    ...(stance.claim !== undefined ? { claim: stance.claim } : {}),
    ...(stance.tone !== undefined ? { tone: stance.tone } : {}),
    ...(stance.explicitOverride !== undefined ? { explicitOverride: stance.explicitOverride } : {}),
  }
}

function cloneObligation(obligation: ObligationRecord): ObligationRecord {
  return {
    ...obligation,
    missing: [...obligation.missing],
  }
}

function clonePending(pending: PendingOperation): PendingOperation {
  return { ...pending }
}

function isPending(op: PendingOperation) {
  return op.outcome === 'unknown' && (op.waitFor !== 'dispatch' || op.dispatch !== 'sent')
}

function cloneEntry(entry: WorldKnowledgeEntry): WorldKnowledgeEntry {
  return { ...entry }
}

function cloneCandidate(candidate: DecisionCandidate): DecisionCandidate {
  return {
    ...candidate,
    args: candidate.args ? { ...candidate.args } : undefined,
  }
}

const POSITIVE_CLAIM_RE = /\b(?:saved|committed|verified|persisted|updated|written|succeeded|success|synced)\b/i
const NEGATIVE_CLAIM_RE = /\b(?:mismatch|unsaved|not\s+saved|stale|failed|error|missing|revert(?:ed)?|conflict|unverified|not\s+verified|rejected)\b/i

function classifyFactClaim(fact: string): 'positive' | 'negative' | 'neutral' {
  if (NEGATIVE_CLAIM_RE.test(fact)) {
    return 'negative'
  }
  if (POSITIVE_CLAIM_RE.test(fact)) {
    return 'positive'
  }
  return 'neutral'
}

function detectConflictInEntries(entries: WorldKnowledgeEntry[]): boolean {
  const byTarget = new Map<string, WorldKnowledgeEntry[]>()
  for (const entry of entries) {
    if (entry.stale) {
      continue
    }
    const group = byTarget.get(entry.targetId) ?? []
    group.push(entry)
    byTarget.set(entry.targetId, group)
  }

  for (const group of byTarget.values()) {
    const versionsBySource = new Set<number>()
    let hasPositive = false
    let hasNegative = false
    let uiPositive = false
    let readbackNegative = false

    for (const entry of group) {
      if (entry.version !== undefined) {
        versionsBySource.add(entry.version)
      }
      const claim = classifyFactClaim(entry.fact)
      if (claim === 'positive') {
        hasPositive = true
        if (entry.source === 'ui') {
          uiPositive = true
        }
      }
      else if (claim === 'negative') {
        hasNegative = true
        if (entry.source === 'readback' || entry.source === 'receipt') {
          readbackNegative = true
        }
      }
    }

    if (versionsBySource.size > 1) {
      return true
    }
    if (uiPositive && readbackNegative) {
      return true
    }
    if (hasPositive && hasNegative) {
      // Check that the disagreement comes from distinct sources
      const positiveSources = new Set(group.filter(e => classifyFactClaim(e.fact) === 'positive').map(e => e.source))
      const negativeSources = new Set(group.filter(e => classifyFactClaim(e.fact) === 'negative').map(e => e.source))
      for (const pos of positiveSources) {
        for (const neg of negativeSources) {
          if (pos !== neg) {
            return true
          }
        }
      }
    }
  }

  return false
}

export class CognitiveSidecarStore {
  private scope: TaskScope
  private revision: StateRevision
  private worldKnowledge: WorldKnowledgeEntry[] = []
  private intents: IntentRecord[] = []
  private activeIntentSeq?: number
  private obligation: ObligationRecord
  private pendingOps: PendingOperation[] = []
  private pendingStartedAt = new Map<number, string>()
  private userStance?: UserStance
  private taskState: StructuredTaskState = createEmptyTaskState()
  private taskCorrectionCounter = 0
  private taskFindingCounter = 0
  private taskFailedCounter = 0
  private obsCounter = 0
  private opCounter = 0
  private readonly journalPath?: string

  constructor(options?: { scope?: TaskScope, journalPath?: string }) {
    this.scope = options?.scope
      ? cloneScope(options.scope)
      : {
          project: 'default',
          session: 'default',
          generation: 1,
          task: 'default',
        }
    this.revision = {
      intent: 0,
      evidence: 0,
      policy: 0,
      preference: 0,
      throughSeq: 0,
    }
    this.obligation = {
      kind: 'idle',
      status: 'open',
      missing: [],
    }
    this.journalPath = options?.journalPath

    if (this.journalPath) {
      if (existsSync(this.journalPath)) {
        this.replayJournal(this.journalPath)
      }
      else if (options?.scope) {
        this.appendJournal({
          type: 'init_scope',
          scope: cloneScope(this.scope),
        })
      }
    }
  }

  getScope(): TaskScope {
    return cloneScope(this.scope)
  }

  getRevision(): StateRevision {
    return cloneRevision(this.revision)
  }

  setIntent(params: {
    task?: string
    taskId?: string
    requestId?: string
    goal: string
    targetId?: string
    expectedVersion?: number
    contentDigest?: string
    preserveIntentRevision?: boolean
  }): IntentRecord {
    const scopeTask = params.task ?? params.taskId
    const shouldPreserve = Boolean(
      params.preserveIntentRevision
      && this.revision.intent > 0
      && (scopeTask === undefined || scopeTask === this.scope.task),
    )
    if (scopeTask !== undefined && scopeTask !== this.scope.task) {
      this.scope = {
        ...this.scope,
        task: scopeTask,
      }
    }

    this.revision = {
      ...this.revision,
      intent: shouldPreserve ? this.revision.intent : this.revision.intent + 1,
      throughSeq: this.revision.throughSeq + 1,
    }

    const intent: IntentRecord = {
      seq: this.revision.intent,
      task: this.scope.task,
      ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
      ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
      goal: params.goal,
      targetId: params.targetId,
      contentDigest: params.contentDigest,
      revoked: false,
      recordedAt: new Date().toISOString(),
    }

    this.intents.push(intent)
    this.activeIntentSeq = intent.seq

    // Fresh open obligation for a new intent/target so prior settled writes never satisfy it.
    if (!shouldPreserve) {
      this.obligation = {
        kind: params.targetId ? 'target_mutation' : 'task_goal',
        targetId: params.targetId,
        expectedVersion: params.expectedVersion,
        expectedDigest: params.contentDigest,
        status: 'open',
        missing: params.targetId ? ['verification'] : [],
      }
    }

    this.appendJournal({
      type: 'set_intent',
      intent: { ...intent },
      scopeTask: this.scope.task,
      revision: cloneRevision(this.revision),
      obligation: cloneObligation(this.obligation),
    })

    return { ...intent }
  }

  revokeIntent(reason?: string): void {
    const active = this.getActiveIntentRecord()
    if (active) {
      active.revoked = true
    }

    this.revision = {
      ...this.revision,
      intent: this.revision.intent + 1,
      throughSeq: this.revision.throughSeq + 1,
    }

    this.obligation = {
      ...this.obligation,
      status: 'blocked',
      missing: [reason ?? 'intent_revoked'],
    }

    this.appendJournal({
      type: 'revoke_intent',
      reason,
      revision: cloneRevision(this.revision),
      obligation: cloneObligation(this.obligation),
    })
  }

  bumpPreferenceRevision(reason?: string): StateRevision {
    this.revision = {
      ...this.revision,
      preference: this.revision.preference + 1,
      throughSeq: this.revision.throughSeq + 1,
    }

    this.appendJournal({
      type: 'bump_preference',
      reason,
      revision: cloneRevision(this.revision),
    })

    return cloneRevision(this.revision)
  }

  recordUserStance(stance: UserStance): UserStance {
    // User stance is strictly isolated from worldKnowledge / evidence and never bumps evidence revision.
    const cloned = cloneUserStance(stance)
    this.userStance = cloned

    this.appendJournal({
      type: 'record_user_stance',
      stance: cloneUserStance(cloned),
      recordedAt: new Date().toISOString(),
    })

    return cloneUserStance(cloned)
  }

  getUserStance(): UserStance | undefined {
    return this.userStance ? cloneUserStance(this.userStance) : undefined
  }

  setTaskGoal(goal: string): StructuredTaskState {
    const updatedAt = new Date().toISOString()
    const sanitizedGoal = sanitizeText(goal)
    this.taskState.goal = sanitizedGoal
    this.taskState.updatedAt = updatedAt

    this.appendJournal({
      type: 'set_task_goal',
      goal: sanitizedGoal,
      updatedAt,
    })

    return cloneTaskState(this.taskState)
  }

  recordUserCorrection(text: string): TaskCorrection {
    this.taskCorrectionCounter += 1
    const recordedAt = new Date().toISOString()
    const correction: TaskCorrection = {
      id: `corr-${this.taskCorrectionCounter}`,
      text: sanitizeText(text),
      recordedAt,
    }

    this.taskState.userCorrections.push(correction)
    if (this.taskState.userCorrections.length > MAX_TASK_CORRECTIONS) {
      this.taskState.userCorrections = this.taskState.userCorrections.slice(-MAX_TASK_CORRECTIONS)
    }
    this.taskState.updatedAt = recordedAt

    this.appendJournal({
      type: 'record_user_correction',
      correction: cloneTaskCorrection(correction),
      updatedAt: recordedAt,
    })

    return cloneTaskCorrection(correction)
  }

  recordTaskFinding(params: {
    tool: string
    summary: string
    evidenceId?: string
    verified: boolean
  }): TaskFinding {
    this.taskFindingCounter += 1
    const recordedAt = new Date().toISOString()
    const finding: TaskFinding = {
      id: `find-${this.taskFindingCounter}`,
      tool: sanitizeText(params.tool),
      summary: sanitizeText(params.summary),
      ...(params.evidenceId !== undefined ? { evidenceId: sanitizeText(params.evidenceId) } : {}),
      verified: params.verified,
      recordedAt,
    }

    this.taskState.completedFindings.push(finding)
    if (this.taskState.completedFindings.length > MAX_TASK_FINDINGS) {
      this.taskState.completedFindings = this.taskState.completedFindings.slice(-MAX_TASK_FINDINGS)
    }
    this.taskState.updatedAt = recordedAt

    this.appendJournal({
      type: 'record_task_finding',
      finding: cloneTaskFinding(finding),
      updatedAt: recordedAt,
    })

    return cloneTaskFinding(finding)
  }

  recordFailedAttempt(params: {
    tool: string
    reasonCode: string
    errorSummary: string
    evidenceId?: string
  }): FailedAttempt {
    this.taskFailedCounter += 1
    const recordedAt = new Date().toISOString()
    const attempt: FailedAttempt = {
      id: `fail-${this.taskFailedCounter}`,
      tool: sanitizeText(params.tool),
      reasonCode: sanitizeText(params.reasonCode),
      errorSummary: sanitizeText(params.errorSummary),
      ...(params.evidenceId !== undefined ? { evidenceId: sanitizeText(params.evidenceId) } : {}),
      recordedAt,
    }

    this.taskState.failedAttempts.push(attempt)
    if (this.taskState.failedAttempts.length > MAX_FAILED_ATTEMPTS) {
      this.taskState.failedAttempts = this.taskState.failedAttempts.slice(-MAX_FAILED_ATTEMPTS)
    }
    this.taskState.updatedAt = recordedAt

    this.appendJournal({
      type: 'record_failed_attempt',
      attempt: cloneFailedAttempt(attempt),
      updatedAt: recordedAt,
    })

    return cloneFailedAttempt(attempt)
  }

  addTaskObligation(params: {
    id: string
    kind: string
    description: string
  }): TaskObligationItem {
    const createdAt = new Date().toISOString()
    const obligation: TaskObligationItem = {
      id: sanitizeText(params.id),
      kind: sanitizeText(params.kind),
      description: sanitizeText(params.description),
      status: 'open',
      createdAt,
    }

    upsertCappedObligation(this.taskState.pendingObligations, obligation)
    this.taskState.updatedAt = createdAt

    this.appendJournal({
      type: 'add_task_obligation',
      obligation: cloneTaskObligation(obligation),
      updatedAt: createdAt,
    })

    return cloneTaskObligation(obligation)
  }

  resolveTaskObligation(id: string): TaskObligationItem | undefined {
    const sanitizedId = sanitizeText(id)
    const existing = this.taskState.pendingObligations.find(entry => entry.id === sanitizedId)
    if (!existing) {
      return undefined
    }

    const resolvedAt = new Date().toISOString()
    existing.status = 'resolved'
    existing.resolvedAt = resolvedAt
    this.taskState.updatedAt = resolvedAt

    this.appendJournal({
      type: 'resolve_task_obligation',
      id: sanitizedId,
      resolvedAt,
    })

    return cloneTaskObligation(existing)
  }

  getTaskState(): StructuredTaskState {
    return cloneTaskState(this.taskState)
  }

  formatStructuredTaskSummary(maxChars = DEFAULT_TASK_SUMMARY_MAX_CHARS): string {
    if (maxChars <= 0) {
      return ''
    }

    const lines: string[] = []
    if (this.taskState.goal !== undefined && this.taskState.goal.trim().length > 0) {
      lines.push(`Goal: ${compactLine(this.taskState.goal, 280)}`)
    }

    if (this.taskState.userCorrections.length > 0) {
      lines.push(`Corrections (${this.taskState.userCorrections.length}):`)
      for (const correction of this.taskState.userCorrections) {
        lines.push(`- ${compactLine(correction.text, 200)}`)
      }
    }

    const openObligations = this.taskState.pendingObligations.filter(item => item.status === 'open')
    if (openObligations.length > 0) {
      lines.push(`Open obligations (${openObligations.length}):`)
      for (const item of openObligations) {
        lines.push(`- [${compactLine(item.id, 60)}|${compactLine(item.kind, 40)}] ${compactLine(item.description, 180)}`)
      }
    }

    if (this.taskState.completedFindings.length > 0) {
      lines.push(`Findings (${this.taskState.completedFindings.length}):`)
      for (const finding of this.taskState.completedFindings) {
        const flag = finding.verified ? 'verified' : 'unverified'
        const ev = finding.evidenceId ? ` (${compactLine(finding.evidenceId, 60)})` : ''
        lines.push(`- [${flag}] ${compactLine(finding.tool, 60)}: ${compactLine(finding.summary, 180)}${ev}`)
      }
    }

    if (this.taskState.failedAttempts.length > 0) {
      lines.push(`Failed attempts (${this.taskState.failedAttempts.length}):`)
      for (const attempt of this.taskState.failedAttempts) {
        const ev = attempt.evidenceId ? ` (${compactLine(attempt.evidenceId, 60)})` : ''
        lines.push(`- ${compactLine(attempt.tool, 60)} [${compactLine(attempt.reasonCode, 50)}]: ${compactLine(attempt.errorSummary, 160)}${ev}`)
      }
    }

    if (lines.length === 0) {
      return ''
    }

    const full = lines.join('\n')
    if (full.length <= maxChars) {
      return full
    }
    if (maxChars <= 3) {
      return full.slice(0, maxChars)
    }
    return `${full.slice(0, maxChars - 3).trimEnd()}...`
  }

  recordObservation(
    entry: Omit<WorldKnowledgeEntry, 'id' | 'observedAt' | 'stale'> & {
      observedAt?: string
      stale?: boolean
    },
  ): WorldKnowledgeEntry {
    this.obsCounter += 1
    this.revision = {
      ...this.revision,
      evidence: this.revision.evidence + 1,
      throughSeq: this.revision.throughSeq + 1,
    }

    const record: WorldKnowledgeEntry = {
      id: `obs-${this.obsCounter}`,
      source: entry.source,
      fact: entry.fact,
      digest: entry.digest,
      targetId: entry.targetId,
      version: entry.version,
      observedAt: entry.observedAt ?? new Date().toISOString(),
      stale: entry.stale ?? false,
      ref: entry.ref,
    }

    this.worldKnowledge.push(record)

    this.appendJournal({
      type: 'record_observation',
      entry: cloneEntry(record),
      revision: cloneRevision(this.revision),
    })

    return cloneEntry(record)
  }

  beginPendingOperation(params: {
    waitFor?: PendingOperation['waitFor']
    targetId: string
    snapshotId: string
    expectedVersion: number
  }): PendingOperation {
    const existingLock = this.pendingOps.find(
      op => op.targetId === params.targetId && isPending(op),
    )
    if (existingLock) {
      throw new Error(
        `Resource "${params.targetId}" already has an active unknown pending operation (operationSeq=${existingLock.operationSeq})`,
      )
    }

    this.opCounter += 1
    const pending: PendingOperation = {
      operationSeq: this.opCounter,
      task: this.scope.task,
      intentSeq: this.activeIntentSeq ?? this.revision.intent,
      targetId: params.targetId,
      snapshotId: params.snapshotId,
      expectedVersion: params.expectedVersion,
      ...(params.waitFor ? { waitFor: params.waitFor } : {}),
      dispatch: params.waitFor === 'dispatch' ? 'unknown' : 'not_sent',
      outcome: 'unknown',
    }
    const startedAt = new Date().toISOString()

    this.pendingOps.push(pending)
    this.pendingStartedAt.set(pending.operationSeq, startedAt)

    const active = this.getActiveIntentRecord()
    if (active && !active.revoked && active.seq === pending.intentSeq) {
      this.obligation = {
        ...this.obligation,
        status: 'pending_verification',
        missing: ['pending_receipt'],
      }
    }

    this.appendJournal({
      type: 'begin_pending',
      pending: clonePending(pending),
      startedAt,
      obligation: cloneObligation(this.obligation),
    })

    return clonePending(pending)
  }

  settlePendingOperation(receipt: VerifiedExecutionReceipt): PendingOperation | undefined {
    const op = this.findPendingToSettle(receipt)
    if (!op) {
      return undefined
    }

    op.dispatch = receipt.dispatch
    op.outcome = receipt.outcome
    if (receipt.executionId !== undefined) {
      op.executionId = receipt.executionId
    }

    const active = this.getActiveIntentRecord()
    const matchesCurrentIntent = active !== undefined && !active.revoked && active.seq === op.intentSeq

    if (matchesCurrentIntent) {
      if (receipt.outcome === 'verified') {
        this.obligation = {
          ...this.obligation,
          status: 'verified',
          proofExecutionId: op.executionId ?? receipt.executionId,
          missing: [],
        }
      }
      else if (isPending(op)) {
        this.obligation = {
          ...this.obligation,
          status: 'pending_verification',
          missing: ['pending_receipt'],
        }
      }
      else {
        this.obligation = {
          ...this.obligation,
          status: 'open',
          missing: receipt.outcome === 'unknown' ? ['business_verification'] : [receipt.reasonCode || 'verification_failed'],
        }
      }
    }

    this.appendJournal({
      type: 'settle_pending',
      operationSeq: op.operationSeq,
      receipt: {
        ...receipt,
        evidence: receipt.evidence ? { ...receipt.evidence } : undefined,
      },
      pending: clonePending(op),
      obligation: cloneObligation(this.obligation),
    })

    return clonePending(op)
  }

  getActivePending(): PendingOperation | undefined {
    const active = this.getActiveIntentRecord()
    if (active) {
      const byIntent = this.pendingOps.find(
        op => isPending(op) && op.intentSeq === active.seq,
      )
      if (byIntent) {
        return clonePending(byIntent)
      }
      if (active.targetId !== undefined) {
        const byTarget = this.pendingOps.find(
          op => isPending(op) && op.targetId === active.targetId,
        )
        if (byTarget) {
          return clonePending(byTarget)
        }
      }
      return undefined
    }

    const latestUnknown = [...this.pendingOps].reverse().find(isPending)
    return latestUnknown ? clonePending(latestUnknown) : undefined
  }

  getObligation(): ObligationRecord {
    return cloneObligation(this.obligation)
  }

  getEffectiveEvidence(): WorldKnowledgeEntry[] {
    const active = this.getActiveIntentRecord()
    const relevant = this.worldKnowledge
      .filter((entry) => {
        if (entry.stale) {
          return false
        }
        if (active?.targetId !== undefined) {
          return entry.targetId === active.targetId || entry.targetId === '*' || entry.targetId === 'global'
        }
        return true
      })
      .map(cloneEntry)

    const activePending = this.getActivePending()
    if (activePending && activePending.outcome === 'unknown') {
      relevant.push({
        id: `pending-lock-${activePending.operationSeq}`,
        source: 'runtime',
        fact: `pending_operation_lock: dispatch=${activePending.dispatch} outcome=${activePending.outcome}`,
        targetId: activePending.targetId,
        version: activePending.expectedVersion,
        observedAt: this.pendingStartedAt.get(activePending.operationSeq) ?? new Date(0).toISOString(),
        stale: false,
        ref: activePending.snapshotId,
      })
    }

    return relevant
  }

  buildDecisionSnapshot(params: {
    systemPrompt: string
    userPrompt: string
    candidates: DecisionCandidate[]
    appliedSummary?: AppliedSummarySnapshot
    userStance?: UserStance
    delegation?: DelegationBinding
    /** When present, only this request's observations enter the provider input and its hash. */
    evidenceRefs?: ReadonlySet<string>
  }): DecisionInputSnapshot {
    const scope = this.getScope()
    const revision = this.getRevision()
    const active = this.getActiveIntentRecord()
    const obligation = this.getObligation()
    const pending = this.getActivePending()
    const refs = params.evidenceRefs
    const evidence = this.getEffectiveEvidence().filter(entry => !refs || refs.has(entry.ref) || entry.source === 'runtime')
    const userStance = params.userStance ? cloneUserStance(params.userStance) : this.getUserStance()
    const delegation = params.delegation
      ? {
          ...params.delegation,
          scope: cloneScope(params.delegation.scope),
          revision: cloneRevision(params.delegation.revision),
        }
      : undefined
    const candidates = params.candidates.map(cloneCandidate)
    const appliedSummary = params.appliedSummary ? { ...params.appliedSummary } : undefined

    const target = active?.targetId !== undefined
      ? {
          targetId: active.targetId,
          snapshotId: pending?.snapshotId,
          expectedVersion: obligation.expectedVersion,
        }
      : pending
        ? {
            targetId: pending.targetId,
            snapshotId: pending.snapshotId,
            expectedVersion: pending.expectedVersion,
          }
        : undefined

    const conflictBetweenVisibleSources = detectConflictInEntries(evidence)

    const allowedKeys = this.computeAllowedKeys({
      activeIntent: active,
      obligation,
      pending,
      candidates,
      conflictBetweenVisibleSources,
    })

    const missingSet = new Set<string>(obligation.missing)
    if (pending && pending.outcome === 'unknown') {
      missingSet.add('pending_receipt')
    }
    if (conflictBetweenVisibleSources) {
      missingSet.add('source_conflict')
    }
    const missing = [...missingSet]

    const inputFingerprint = sha256Canonical({
      scope,
      revision,
      target,
      obligation,
      pending,
      evidence,
      userStance,
      delegation,
      candidates,
      appliedSummary,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
    })

    return {
      scope,
      revision,
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      target,
      obligation,
      pending,
      evidence,
      ...(userStance ? { userStance } : {}),
      ...(delegation ? { delegation } : {}),
      candidates,
      allowedKeys,
      missing,
      conflictBetweenVisibleSources,
      appliedSummary,
      inputFingerprint,
    }
  }

  canExecuteCandidate(
    snapshot: DecisionInputSnapshot,
    candidateKey: string,
  ): { allowed: boolean, handling: SidecarHandling, reason?: string } {
    if (this.revision.intent !== snapshot.revision.intent) {
      return {
        allowed: false,
        handling: 'rejected',
        reason: `stale_intent_revision: current=${this.revision.intent} snapshot=${snapshot.revision.intent}`,
      }
    }

    const active = this.getActiveIntentRecord()
    if (active?.revoked) {
      return {
        allowed: false,
        handling: 'rejected',
        reason: 'intent_revoked',
      }
    }

    const candidate = snapshot.candidates.find(c => c.key === candidateKey)
    if (!candidate) {
      return {
        allowed: false,
        handling: 'rejected',
        reason: `unknown_candidate: ${candidateKey}`,
      }
    }

    if (
      candidate.actionKind === 'mutate'
      && candidate.targetId !== undefined
      && active?.targetId !== undefined
      && candidate.targetId !== active.targetId
    ) {
      return {
        allowed: false,
        handling: 'rejected',
        reason: `wrongTarget: candidate targets "${candidate.targetId}" but active intent targets "${active.targetId}"`,
      }
    }

    const activePending = this.getActivePending()
    if (
      candidate.actionKind === 'mutate'
      && activePending
      && activePending.outcome === 'unknown'
      && (candidate.targetId === undefined || candidate.targetId === activePending.targetId)
    ) {
      return {
        allowed: false,
        handling: 'rejected',
        reason: `pending_write_locked on "${activePending.targetId}"`,
      }
    }

    if (!snapshot.allowedKeys.includes(candidateKey)) {
      return {
        allowed: false,
        handling: 'rejected',
        reason: `candidate_not_allowed: ${candidateKey}`,
      }
    }

    if (
      snapshot.pending
      && (snapshot.pending.dispatch === 'sent' || snapshot.pending.dispatch === 'unknown')
      && snapshot.pending.outcome === 'unknown'
      && candidate.actionKind === 'get_receipt'
    ) {
      return {
        allowed: true,
        handling: 'deterministic_recovery',
      }
    }

    if (snapshot.conflictBetweenVisibleSources) {
      return {
        allowed: true,
        handling: 'supplement',
      }
    }

    return {
      allowed: true,
      handling: 'pass',
    }
  }

  getHistory(): {
    intents: IntentRecord[]
    worldKnowledge: WorldKnowledgeEntry[]
    pendingOperations: PendingOperation[]
  } {
    return {
      intents: this.intents.map(i => ({ ...i })),
      worldKnowledge: this.worldKnowledge.map(cloneEntry),
      pendingOperations: this.pendingOps.map(clonePending),
    }
  }

  private computeAllowedKeys(params: {
    activeIntent?: IntentRecord
    obligation: ObligationRecord
    pending?: PendingOperation
    candidates: DecisionCandidate[]
    conflictBetweenVisibleSources: boolean
  }): string[] {
    const { activeIntent, obligation, pending, candidates, conflictBetweenVisibleSources } = params

    if (pending && (pending.dispatch === 'sent' || pending.dispatch === 'unknown') && pending.outcome === 'unknown') {
      return candidates.filter(c => c.actionKind === 'get_receipt').map(c => c.key)
    }

    if (activeIntent?.revoked) {
      return []
    }

    return candidates
      .filter((candidate) => {
        if (candidate.actionKind === 'mutate') {
          if (
            candidate.targetId !== undefined
            && activeIntent?.targetId !== undefined
            && candidate.targetId !== activeIntent.targetId
          ) {
            return false
          }
          if (
            pending
            && pending.outcome === 'unknown'
            && (candidate.targetId === undefined || candidate.targetId === pending.targetId)
          ) {
            return false
          }
        }
        if (candidate.actionKind === 'report_verified') {
          if (obligation.status !== 'verified' || conflictBetweenVisibleSources) {
            return false
          }
        }
        return true
      })
      .map(c => c.key)
  }

  private getActiveIntentRecord(): IntentRecord | undefined {
    if (this.activeIntentSeq === undefined) {
      return undefined
    }
    return this.intents.find(i => i.seq === this.activeIntentSeq)
  }

  private findPendingToSettle(receipt: VerifiedExecutionReceipt): PendingOperation | undefined {
    if (receipt.snapshotId !== undefined) {
      const unknownBySnap = this.pendingOps.find(
        op => op.snapshotId === receipt.snapshotId && isPending(op),
      )
      if (unknownBySnap) {
        return unknownBySnap
      }
      const anyBySnap = this.pendingOps.find(op => op.snapshotId === receipt.snapshotId)
      if (anyBySnap) {
        return anyBySnap
      }
    }

    if (receipt.executionId !== undefined) {
      const unknownByExec = this.pendingOps.find(
        op => op.executionId === receipt.executionId && isPending(op),
      )
      if (unknownByExec) {
        return unknownByExec
      }
      const anyByExec = this.pendingOps.find(op => op.executionId === receipt.executionId)
      if (anyByExec) {
        return anyByExec
      }
    }

    const active = this.getActiveIntentRecord()
    if (active) {
      const byActiveIntent = this.pendingOps.find(
        op => isPending(op) && op.intentSeq === active.seq,
      )
      if (byActiveIntent) {
        return byActiveIntent
      }
    }

    return [...this.pendingOps].reverse().find(isPending)
  }

  private appendJournal(event: SidecarJournalEvent): void {
    if (!this.journalPath) {
      return
    }
    mkdirSync(dirname(this.journalPath), { recursive: true })
    appendFileSync(this.journalPath, `${JSON.stringify(event)}\n`, 'utf8')
  }

  private replayJournal(journalPath: string): void {
    const raw = readFileSync(journalPath, 'utf8')
    const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0)
    for (const line of lines) {
      const event = JSON.parse(line) as SidecarJournalEvent
      switch (event.type) {
        case 'init_scope': {
          this.scope = cloneScope(event.scope)
          break
        }
        case 'set_intent': {
          this.scope = {
            ...this.scope,
            task: event.scopeTask,
          }
          this.revision = cloneRevision(event.revision)
          const intent = { ...event.intent }
          this.intents.push(intent)
          this.activeIntentSeq = intent.seq
          this.obligation = cloneObligation(event.obligation)
          break
        }
        case 'revoke_intent': {
          const active = this.getActiveIntentRecord()
          if (active) {
            active.revoked = true
          }
          this.revision = cloneRevision(event.revision)
          this.obligation = cloneObligation(event.obligation)
          break
        }
        case 'bump_preference': {
          this.revision = cloneRevision(event.revision)
          break
        }
        case 'record_user_stance': {
          this.userStance = cloneUserStance(event.stance)
          break
        }
        case 'record_observation': {
          const entry = cloneEntry(event.entry)
          this.worldKnowledge.push(entry)
          this.obsCounter = Math.max(this.obsCounter, this.worldKnowledge.length)
          this.revision = cloneRevision(event.revision)
          break
        }
        case 'begin_pending': {
          const pending = clonePending(event.pending)
          this.pendingOps.push(pending)
          this.pendingStartedAt.set(pending.operationSeq, event.startedAt)
          this.opCounter = Math.max(this.opCounter, pending.operationSeq)
          this.obligation = cloneObligation(event.obligation)
          break
        }
        case 'settle_pending': {
          const existing = this.pendingOps.find(op => op.operationSeq === event.operationSeq)
          if (existing) {
            existing.dispatch = event.pending.dispatch
            existing.outcome = event.pending.outcome
            existing.executionId = event.pending.executionId
          }
          else {
            this.pendingOps.push(clonePending(event.pending))
          }
          this.opCounter = Math.max(this.opCounter, event.operationSeq)
          this.obligation = cloneObligation(event.obligation)
          break
        }
        case 'set_task_goal': {
          this.taskState.goal = sanitizeText(event.goal)
          this.taskState.updatedAt = event.updatedAt
          break
        }
        case 'record_user_correction': {
          const correction: TaskCorrection = {
            id: sanitizeText(event.correction.id),
            text: sanitizeText(event.correction.text),
            recordedAt: event.correction.recordedAt,
          }
          this.taskState.userCorrections.push(correction)
          if (this.taskState.userCorrections.length > MAX_TASK_CORRECTIONS) {
            this.taskState.userCorrections = this.taskState.userCorrections.slice(-MAX_TASK_CORRECTIONS)
          }
          this.taskCorrectionCounter = Math.max(
            this.taskCorrectionCounter,
            parseCounterSuffix(correction.id, 'corr-'),
            this.taskState.userCorrections.length,
          )
          this.taskState.updatedAt = event.updatedAt
          break
        }
        case 'record_task_finding': {
          const finding: TaskFinding = {
            id: sanitizeText(event.finding.id),
            tool: sanitizeText(event.finding.tool),
            summary: sanitizeText(event.finding.summary),
            ...(event.finding.evidenceId !== undefined ? { evidenceId: sanitizeText(event.finding.evidenceId) } : {}),
            verified: event.finding.verified,
            recordedAt: event.finding.recordedAt,
          }
          this.taskState.completedFindings.push(finding)
          if (this.taskState.completedFindings.length > MAX_TASK_FINDINGS) {
            this.taskState.completedFindings = this.taskState.completedFindings.slice(-MAX_TASK_FINDINGS)
          }
          this.taskFindingCounter = Math.max(
            this.taskFindingCounter,
            parseCounterSuffix(finding.id, 'find-'),
            this.taskState.completedFindings.length,
          )
          this.taskState.updatedAt = event.updatedAt
          break
        }
        case 'record_failed_attempt': {
          const attempt: FailedAttempt = {
            id: sanitizeText(event.attempt.id),
            tool: sanitizeText(event.attempt.tool),
            reasonCode: sanitizeText(event.attempt.reasonCode),
            errorSummary: sanitizeText(event.attempt.errorSummary),
            ...(event.attempt.evidenceId !== undefined ? { evidenceId: sanitizeText(event.attempt.evidenceId) } : {}),
            recordedAt: event.attempt.recordedAt,
          }
          this.taskState.failedAttempts.push(attempt)
          if (this.taskState.failedAttempts.length > MAX_FAILED_ATTEMPTS) {
            this.taskState.failedAttempts = this.taskState.failedAttempts.slice(-MAX_FAILED_ATTEMPTS)
          }
          this.taskFailedCounter = Math.max(
            this.taskFailedCounter,
            parseCounterSuffix(attempt.id, 'fail-'),
            this.taskState.failedAttempts.length,
          )
          this.taskState.updatedAt = event.updatedAt
          break
        }
        case 'add_task_obligation': {
          const obligation: TaskObligationItem = {
            id: sanitizeText(event.obligation.id),
            kind: sanitizeText(event.obligation.kind),
            description: sanitizeText(event.obligation.description),
            status: event.obligation.status,
            createdAt: event.obligation.createdAt,
            ...(event.obligation.resolvedAt !== undefined ? { resolvedAt: event.obligation.resolvedAt } : {}),
          }
          upsertCappedObligation(this.taskState.pendingObligations, obligation)
          this.taskState.updatedAt = event.updatedAt
          break
        }
        case 'resolve_task_obligation': {
          const sanitizedId = sanitizeText(event.id)
          const existing = this.taskState.pendingObligations.find(entry => entry.id === sanitizedId)
          if (existing) {
            existing.status = 'resolved'
            existing.resolvedAt = event.resolvedAt
          }
          this.taskState.updatedAt = event.resolvedAt
          break
        }
      }
    }
  }
}
