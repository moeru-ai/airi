import type {
  AgentExecutionContracts,
  EvidenceOrigin,
  ModelPathProvider,
  ModelProposal,
  OpenLocalChatToolsResponse,
  OpenLocalToolDefinition,
  StratifiedReplayBuffer,
  StructuredTaskState,
  UserStance,
  VerifiedExecutionReceipt,
  VerifiedSftTrajectorySample,
} from '@proj-airi/computer-use-mcp'
import type { CompletionCheck } from '@proj-airi/core-agent'

import type { ElectronMcpCallToolPayload, ElectronMcpCallToolResult } from '../../../../shared/eventa'
import type {
  DualPathAutonomyEpisode,
  DualPathInferenceBackend,
  DualPathReadEvidenceResponse,
  DualPathStepPayload,
  DualPathStepResponse,
  InventoryCheck,
} from '../../../../shared/eventa/dual-path'
import type { LibraryMatchResult, OperationalLibrary } from './library'

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { CognitiveSidecarStore, DualLineCompactor, mapExecutionContractsToReceipt, redactText, redactValue } from '@proj-airi/computer-use-mcp'
import { bundledTerminalServerName } from '@proj-airi/stage-shared/terminal-approval'

import { classifyEpisodeOutcome, getIsoWeekId } from './autonomy-telemetry'
import { evaluateGeneralCompletion } from './completion-verifier'
import { EvidenceVault } from './evidence-vault'
import { buildHostFactSkeletonFromTaskState, formatHostFactSkeletonForPrompt } from './fact-skeleton'
import { DirectoryInventory } from './inventory'

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function contracts(value: Record<string, unknown>, tool: string): value is Record<string, unknown> & AgentExecutionContracts {
  const { modelDecision: decision, authorization, execution, businessVerification: proof } = value
  return record(decision) && decision.kind === 'model_decision' && decision.toolName === tool
    && record(authorization) && authorization.kind === 'authorization'
    && record(execution) && execution.kind === 'execution'
    && typeof execution.executionId === 'string' && Boolean(execution.executionId.trim())
    && record(proof) && proof.kind === 'business_verification'
    && (proof.executionId === execution.executionId || (proof.executionId === undefined && proof.status === 'not_run'))
}

function receipt(dispatch: VerifiedExecutionReceipt['dispatch'], outcome: VerifiedExecutionReceipt['outcome'], reasonCode: string): VerifiedExecutionReceipt {
  return { dispatch, outcome, reasonCode, text: reasonCode }
}

/** Only the bundled, Host-authenticated call site can supply the execution envelope. */
export function chatReceipt(tool: string, result: ElectronMcpCallToolResult, pending?: { executionId?: string }): VerifiedExecutionReceipt {
  const data = result.structuredContent
  if (result.dispatchOutcome === 'failed_before_dispatch')
    return receipt('not_sent', 'not_attempted', 'failed_before_dispatch')
  if (result.dispatchOutcome === 'outcome_unknown' || data?.doNotReplay === true || data?.status === 'unknown') {
    const unknown = receipt('unknown', 'unknown', 'outcome_unknown')
    if (data && contracts(data, tool))
      unknown.executionId = data.execution.executionId
    return unknown
  }
  if (data?.status === 'approval_required')
    return receipt('not_sent', 'not_attempted', 'approval_pending')
  if (data?.status === 'invalid_params')
    return receipt('not_sent', 'not_attempted', 'invalid_params')
  if (data?.status === 'rejected' || data?.status === 'cancelled' || data?.status === 'blocked' || data?.status === 'denied')
    return receipt('not_sent', 'not_attempted', 'approval_not_granted')
  if (data && contracts(data, tool)) {
    const mapped = mapExecutionContractsToReceipt(data)
    if (tool === 'computer_verify' && pending && mapped.outcome === 'verified' && pending.executionId !== mapped.executionId)
      return receipt('sent', 'unknown', 'unrelated_execution')
    // A contradictory success can neither create a training label nor release a write lock.
    if (mapped.outcome === 'verified' && (result.isError || data.execution.status !== 'delivered'
      || data.execution.dispatch !== 'accepted' || data.execution.doNotReplay
      || data.businessVerification.executionLink === 'caller_supplied' || data.businessVerification.executionLink === 'absent'
      || typeof data.businessVerification.evidenceRef !== 'string' || !data.businessVerification.evidenceRef.trim()
      || !['granted', 'not_required'].includes(data.authorization.status))) {
      return receipt('unknown', 'unknown', 'inconsistent_contracts')
    }
    return { ...receipt(mapped.dispatch, mapped.outcome, mapped.reasonCode), executionId: mapped.executionId }
  }
  if (tool === 'computer_observe' || tool === 'computer_verify')
    return receipt('sent', 'unknown', 'observation_only')
  if (tool === 'terminal_exec' && data) {
    if (data.executorInvoked === false || data.noNewDispatch === true || data.status === 'expired')
      return receipt('not_sent', 'not_attempted', 'terminal_not_started')
    if (data.terminalLifecycle === 'closed' || data.status === 'executed' || data.status === 'failed')
      return receipt('sent', 'unknown', 'process_finished_without_business_proof')
  }
  return receipt('unknown', 'unknown', 'missing_execution_contract')
}

type Summarize = ConstructorParameters<typeof DualLineCompactor>[0]

function evidenceDigest(tool: string, result: ElectronMcpCallToolResult, outcome: VerifiedExecutionReceipt) {
  if (result.isError || outcome.dispatch !== 'sent')
    return
  const data = result.structuredContent
  if (outcome.outcome === 'verified' && data && contracts(data, tool)) {
    const proof = data.businessVerification
    return fingerprint(['verified', proof.check, proof.observed ?? proof.evidenceRef])
  }
  if (tool === 'terminal_exec' && data?.status === 'executed') {
    if (result.decisionEvidence?.digest)
      return result.decisionEvidence.digest
    const nested = record(data.result) ? data.result : undefined
    const stdout = typeof data.stdout === 'string'
      ? data.stdout
      : (nested && typeof nested.stdout === 'string' ? nested.stdout : '')
    const exitCode = typeof data.exitCode === 'number'
      ? data.exitCode
      : (nested && typeof nested.exitCode === 'number' ? nested.exitCode : 0)
    if (exitCode === 0 && stdout.trim().length > 0)
      return fingerprint(['terminal_exec_stdout', stdout.slice(0, 4_000)])
    return undefined
  }
  if (tool === 'computer_observe')
    return result.decisionEvidence?.digest
  if (tool === 'computer_verify' && data?.evidenceScope === 'window_state' && typeof data.observed === 'string' && data.observed.trim())
    return fingerprint([data.check, data.observed])
}

const WINDOWS_PATH_RE = /[a-z]:[\\/][^\s"'<>|;,)\]]+/gi
const POSIX_ABS_PATH_RE = /(^|[\s"'(=:,;[])(\/(?:home|Users|root|etc|var|tmp|opt|usr|mnt|media|private|Volumes)(?:\/[^\s"'<>|;,)\]]*)?)/g

function redactSftText(text: string): string {
  return redactText(text)
    .value
    .replace(WINDOWS_PATH_RE, '[REDACTED_PATH]')
    .replace(POSIX_ABS_PATH_RE, '$1[REDACTED_PATH]')
}

const LEADING_TIME_PREFIX_RE = /^\[\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\]\s*/
const CASUAL_GREETING_RE = /^(?:hi|hello|hey|yo|morning|good\s+(?:morning|afternoon|evening|night)|how are you|what are you up to|what are you doing|who are you|what model are you(?: driven by)?)\b[\s!?.~]*$/i
const CORRECTION_PATTERNS_RE = /\b(?:instead|actually|change to|changed to|switch to|replaced? with|rather than|wait|no,|don't|do not|stop using|not this|redo|re-do)\b/i
const READ_ONLY_TERMINAL_RE = /^\s*(?:Get-ChildItem|Get-Content|Get-Item|Get-Location|Get-Process|Get-NetTCPConnection|Test-Path|Select-String|Measure-Object|nvidia-smi|ls|dir|cat|type|pwd|echo|git\s+(?:status|diff|log|show|rev-parse|branch|tag)|node\s+-v|python\s+--version|pnpm\s+--version)\b/i
const SHELL_MUTATION_RE = /[>|]|Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item|mkdir|rmdir|rm\s|del\s|mv\s|cp\s|touch\s|chmod\s|chown\s|npm\s+install|pnpm\s+(?:add|install|remove)|git\s+(?:commit|push|reset|checkout|clean|rebase|merge)|;\s*\S/i

const DRIVE_ROOT_RE = /^[a-z]:[\\/]?$/i
const UNC_ROOT_RE = /^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/
const MAX_RUNTIME_SYSTEM_PROMPT_CHARS = 16_000
const MAX_SFT_TERMINAL_RESULT_CHARS = 24_000
const MAX_COMPACT_LOCAL_TERMINAL_CHARS = 2_400

export function isDriveRootCwd(cwd: unknown): boolean {
  if (typeof cwd !== 'string')
    return false
  const trimmed = cwd.trim()
  if (!trimmed)
    return false
  return trimmed === '/' || trimmed === '\\' || DRIVE_ROOT_RE.test(trimmed) || UNC_ROOT_RE.test(trimmed)
}

function capTerminalContentForLocalContext(
  content: NonNullable<ElectronMcpCallToolResult['content']>,
  evidenceId?: string,
) {
  const trimmedContent = content.map(part =>
    part.type === 'text' && typeof part.text === 'string'
      ? { ...part, text: part.text.replace(/[ \t]+$/gm, '') }
      : part,
  )
  let totalChars = 0
  for (const part of trimmedContent) {
    if (part.type === 'text' && typeof part.text === 'string')
      totalChars += part.text.length
  }
  if (totalChars <= MAX_COMPACT_LOCAL_TERMINAL_CHARS)
    return trimmedContent
  const suffix = `\n...[truncated for local context; full output saved in evidenceId=${evidenceId ?? 'vault'}]`
  let remaining = MAX_COMPACT_LOCAL_TERMINAL_CHARS
  let appended = false
  return trimmedContent.map((part) => {
    if (part.type !== 'text' || typeof part.text !== 'string')
      return part
    if (remaining <= 0)
      return { ...part, text: appended ? '' : (appended = true, suffix) }
    if (part.text.length <= remaining) {
      remaining -= part.text.length
      return part
    }
    const kept = part.text.slice(0, remaining)
    remaining = 0
    appended = true
    return { ...part, text: `${kept}${suffix}` }
  }).filter(part => part.type !== 'text' || (typeof part.text === 'string' && part.text.length > 0))
}

function compactStructuredContentForLocalContext(
  sc: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!sc)
    return undefined
  const kept: Record<string, unknown> = {}
  const scalarKeys = [
    'status',
    'action',
    'reason',
    'reasonCode',
    'error',
    'doNotReplay',
    'preparedId',
    'approval',
    'evidenceScope',
    'check',
    'observed',
    'windowState',
    'terminalLifecycle',
    'executorInvoked',
    'noNewDispatch',
  ]
  for (const key of scalarKeys) {
    if (key in sc && sc[key] !== undefined)
      kept[key] = sc[key]
  }
  if (record(sc.execution)) {
    kept.execution = {
      ...(typeof sc.execution.executionId === 'string' ? { executionId: sc.execution.executionId } : {}),
      ...(typeof sc.execution.status === 'string' ? { status: sc.execution.status } : {}),
      ...(typeof sc.execution.dispatch === 'string' ? { dispatch: sc.execution.dispatch } : {}),
    }
  }
  if (record(sc.businessVerification)) {
    kept.businessVerification = {
      ...(typeof sc.businessVerification.status === 'string' ? { status: sc.businessVerification.status } : {}),
      ...(typeof sc.businessVerification.check === 'string' ? { check: sc.businessVerification.check } : {}),
      ...(sc.businessVerification.observed !== undefined ? { observed: sc.businessVerification.observed } : {}),
      ...(typeof sc.businessVerification.evidenceRef === 'string' ? { evidenceRef: sc.businessVerification.evidenceRef } : {}),
    }
  }
  const backendRes = record(sc.backendResult)
    ? sc.backendResult
    : (record(sc.result) && record(sc.result.structuredContent) && record(sc.result.structuredContent.backendResult)
        ? sc.result.structuredContent.backendResult
        : undefined)
  if (backendRes) {
    kept.backendResult = {
      ...(typeof backendRes.exitCode === 'number' ? { exitCode: backendRes.exitCode } : {}),
      ...(typeof backendRes.timedOut === 'boolean' ? { timedOut: backendRes.timedOut } : {}),
      ...(typeof backendRes.effectiveCwd === 'string' ? { effectiveCwd: backendRes.effectiveCwd } : {}),
    }
  }
  return kept
}

function isReadOnlyTerminalCommand(args?: Record<string, unknown>): boolean {
  const cmd = typeof args?.command === 'string' ? args.command.trim() : ''
  if (!cmd)
    return false
  return READ_ONLY_TERMINAL_RE.test(cmd) && !SHELL_MUTATION_RE.test(cmd)
}

function extractResultText(result: ElectronMcpCallToolResult): string {
  const parts: string[] = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  if (parts.length > 0)
    return parts.join('\n')
  if (result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent)
    }
    catch {
      return ''
    }
  }
  return ''
}

function summarizeArgsMetadata(args?: Record<string, unknown>): string {
  if (!args)
    return ''
  try {
    return JSON.stringify(args)
  }
  catch {
    return ''
  }
}

function summarizeToolMetadata(tool: string, result: ElectronMcpCallToolResult, outcome: VerifiedExecutionReceipt): string {
  const data = result.structuredContent
  const parts: string[] = []
  if (data && contracts(data, tool)) {
    const proof = data.businessVerification
    if (proof.check)
      parts.push(`check=${String(proof.check)}`)
    if (proof.observed !== undefined)
      parts.push(`observed=${String(proof.observed).slice(0, 120)}`)
    if (proof.evidenceRef)
      parts.push(`evidenceRef=${String(proof.evidenceRef).slice(0, 60)}`)
    if (parts.length > 0)
      return redactText(`${outcome.outcome} (${parts.join(', ')})`).value
  }
  if (data) {
    if (typeof data.check === 'string' && data.check.trim())
      parts.push(`check=${data.check.trim()}`)
    if (typeof data.observed === 'string' && data.observed.trim())
      parts.push(`observed=${data.observed.trim().slice(0, 120)}`)
    if (typeof data.error === 'string' && data.error.trim())
      parts.push(`error=${data.error.trim().slice(0, 160)}`)
    if (typeof data.message === 'string' && data.message.trim())
      parts.push(`message=${data.message.trim().slice(0, 160)}`)
    if (typeof data.status === 'string' && data.status.trim())
      parts.push(`status=${data.status.trim()}`)
    if (typeof data.stdout === 'string') {
      const lineCount = data.stdout.trim() ? data.stdout.trim().split(/\r?\n/).length : 0
      parts.push(`stdout_lines=${lineCount}`)
    }
    if (typeof data.exitCode === 'number')
      parts.push(`exitCode=${data.exitCode}`)
  }
  if (parts.length > 0)
    return redactText(parts.join(', ')).value
  return redactText(outcome.reasonCode).value
}

export interface ChatEpisodeContext {
  modelId: string
  backend: DualPathInferenceBackend | 'closed-api'
  adapterId: string
  personaVectorActive: boolean
  personaVectorScale?: number
}

/** One durable journal per chat, with an in-memory compact job scoped to the current request. */
class ChatSession {
  readonly store: CognitiveSidecarStore
  readonly compact: DualLineCompactor
  readonly vault: EvidenceVault
  private request?: string
  private taskId?: string
  private inventory?: DirectoryInventory
  private turnMutations = 0
  private turnVerificationsAfterLastMutation = 0
  private nudgesIssued = 0
  private lastUserText?: string
  private runtimeSystemPrompt?: string
  private runtimeTools?: Array<Record<string, unknown>>
  private lastObserveToolMessage?: string
  private lastTerminalToolMessage?: string
  private taskActionToolResults: Array<{ tool: string, result: string }> = []
  private taskVerifiedSteps: Array<{ name: string, arguments: Record<string, unknown>, rawBlock: string, toolResult?: string }> = []
  private lastRejectedCompletion?: string
  private taskEpisodeId?: string
  private taskEpisodeSeq = 0
  private taskAttemptSeq = 1
  private taskDelegationCount = 0
  private taskCorrectionCount = 0
  private taskSidecarRecoveryCount = 0
  private taskToolCallCount = 0
  private taskHadFailure = false
  private taskHadMutation = false
  private taskCompletedReadOnly = false
  private taskVerified = false
  private taskLibraryRescued = false
  private pendingLibraryRescue?: { cardId: string, failedTool: string, failedRawBlock?: string }
  private taskToolsUsed = new Set<string>()
  readonly prefix = new Map<string, string>()

  constructor(
    root: string,
    readonly session: string,
    summarize: Summarize,
    private readonly replay: StratifiedReplayBuffer,
    private readonly stripImagesForTextOnly?: () => boolean,
    private readonly getEpisodeContext?: () => ChatEpisodeContext,
    private readonly onEpisode?: (episode: DualPathAutonomyEpisode) => void,
    private readonly library?: OperationalLibrary,
  ) {
    this.store = new CognitiveSidecarStore({
      scope: { session, project: 'chat', generation: 1, task: 'tools' },
      journalPath: join(root, 'sessions', `${session}.jsonl`),
    })
    this.vault = new EvidenceVault(root, session)
    this.compact = new DualLineCompactor(summarize)
  }

  private ensureTaskEpisodeId(): string {
    if (!this.taskEpisodeId) {
      this.taskEpisodeSeq += 1
      this.taskEpisodeId = fingerprint([this.session, this.taskId ?? 'default', this.taskEpisodeSeq, Date.now()]).slice(0, 16)
    }
    return this.taskEpisodeId
  }

  private currentAttemptId(): string {
    return `${this.ensureTaskEpisodeId()}#a${this.taskAttemptSeq}`
  }

  markDelegated(): void {
    this.taskDelegationCount += 1
  }

  flushEpisode(override?: Partial<ChatEpisodeContext>): DualPathAutonomyEpisode | undefined {
    if (this.taskToolCallCount === 0 && this.taskDelegationCount === 0 && this.taskCorrectionCount === 0)
      return undefined
    const ctx = this.getEpisodeContext?.() ?? {
      modelId: 'unknown',
      backend: 'llama-gguf' as const,
      adapterId: 'base',
      personaVectorActive: false,
    }
    const merged: ChatEpisodeContext = {
      modelId: override?.modelId ?? ctx.modelId,
      backend: override?.backend ?? ctx.backend,
      adapterId: override?.adapterId ?? ctx.adapterId,
      personaVectorActive: override?.personaVectorActive ?? ctx.personaVectorActive,
      personaVectorScale: override?.personaVectorScale ?? ctx.personaVectorScale,
    }
    const episode: DualPathAutonomyEpisode = {
      episodeId: this.ensureTaskEpisodeId(),
      weekId: getIsoWeekId(),
      recordedAt: new Date().toISOString(),
      sessionId: this.session,
      ...(this.taskId ? { taskId: this.taskId } : {}),
      outcome: classifyEpisodeOutcome({
        verified: this.taskVerified,
        completedCleanly: this.taskCompletedReadOnly && !this.taskHadMutation && (!this.taskHadFailure || this.taskLibraryRescued),
        hadFailure: this.taskHadFailure && !this.taskLibraryRescued,
        delegationCount: this.taskDelegationCount,
        correctionCount: this.taskCorrectionCount,
        sidecarRecoveryCount: this.taskSidecarRecoveryCount,
      }),
      modelId: merged.modelId,
      backend: merged.backend,
      adapterId: merged.adapterId,
      personaVectorActive: merged.personaVectorActive,
      ...(merged.personaVectorScale !== undefined ? { personaVectorScale: merged.personaVectorScale } : {}),
      toolCallCount: this.taskToolCallCount,
      delegationCount: this.taskDelegationCount,
      correctionCount: this.taskCorrectionCount,
      verified: this.taskVerified,
      toolsUsed: [...this.taskToolsUsed],
    }
    this.onEpisode?.(episode)
    return episode
  }

  private resetTaskTelemetry(flushPrevious: boolean): void {
    if (flushPrevious)
      this.flushEpisode()
    this.taskEpisodeId = undefined
    this.taskAttemptSeq = 1
    this.taskDelegationCount = 0
    this.taskCorrectionCount = 0
    this.taskSidecarRecoveryCount = 0
    this.taskToolCallCount = 0
    this.taskHadFailure = false
    this.taskHadMutation = false
    this.taskCompletedReadOnly = false
    this.taskVerified = false
    this.taskLibraryRescued = false
    this.pendingLibraryRescue = undefined
    this.taskToolsUsed.clear()
    this.taskActionToolResults = []
    this.lastRejectedCompletion = undefined
  }

  /**
   * Decouples cross-turn `taskId` from per-turn `requestId`.
   * Single-argument legacy calls treat the value strictly as `requestId` without overwriting `scope.task`.
   */
  activate(taskIdOrRequestId: string, maybeRequestId?: string) {
    const hasExplicitTask = maybeRequestId !== undefined
    const requestId = hasExplicitTask ? maybeRequestId : taskIdOrRequestId
    const nextTaskId = hasExplicitTask ? taskIdOrRequestId : this.taskId
    const request = fingerprint(requestId)
    if (request !== this.request || nextTaskId !== this.taskId) {
      const sameActiveTask = hasExplicitTask && this.taskId !== undefined && nextTaskId === this.taskId
      this.request = request
      this.taskId = nextTaskId
      this.inventory = undefined
      this.turnMutations = 0
      this.turnVerificationsAfterLastMutation = 0
      this.nudgesIssued = 0
      if (sameActiveTask) {
        // Keep cross-turn prefix and compacted summaries intact within the same taskId.
        this.store.setIntent({
          taskId: nextTaskId,
          requestId,
          goal: 'chat_tool_request',
          targetId: this.session,
          contentDigest: request,
          preserveIntentRevision: true,
        })
      }
      else {
        this.prefix.clear()
        this.store.setIntent({
          ...(nextTaskId !== undefined ? { taskId: nextTaskId } : {}),
          requestId,
          goal: 'chat_tool_request',
          targetId: this.session,
          contentDigest: request,
        })
        const revision = this.store.getRevision()
        this.compact.onIntentOrPrefixChanged({
          scope: this.store.getScope(),
          intentRevision: revision.intent,
          preferenceRevision: revision.preference,
        })
      }
    }
    return request
  }

  recordUserStance(stance: UserStance) {
    return this.store.recordUserStance(stance)
  }

  recordUserTurn(text: string): { ok: boolean, kind: 'goal' | 'correction' | 'none' } {
    const trimmed = text.trim()
    if (!trimmed)
      return { ok: true, kind: 'none' }
    const cleaned = trimmed.replace(LEADING_TIME_PREFIX_RE, '').trim()
    this.lastUserText = trimmed
    const state = this.store.getTaskState()
    if (!state.goal) {
      if (!cleaned || CASUAL_GREETING_RE.test(cleaned))
        return { ok: true, kind: 'none' }
      this.resetTaskTelemetry(true)
      this.taskVerifiedSteps = []
      this.lastObserveToolMessage = undefined
      this.lastTerminalToolMessage = undefined
      this.store.setTaskGoal(trimmed)
      return { ok: true, kind: 'goal' }
    }
    if (CORRECTION_PATTERNS_RE.test(trimmed)) {
      const priorCompletion = this.taskVerifiedSteps.map(s => s.rawBlock).join('\n').trim()
      if (priorCompletion)
        this.lastRejectedCompletion = priorCompletion
      if (this.taskEpisodeId)
        this.replay.revokeAttempt(this.currentAttemptId(), 'user_correction')
      this.taskAttemptSeq += 1
      this.taskCorrectionCount += 1
      this.taskVerifiedSteps = []
      this.taskActionToolResults = []
      this.lastObserveToolMessage = undefined
      this.lastTerminalToolMessage = undefined
      this.store.recordUserCorrection(trimmed)
      this.flushEpisode()
      return { ok: true, kind: 'correction' }
    }
    return { ok: true, kind: 'none' }
  }

  setRuntimePromptContext(payload: { systemPrompt?: string, tools?: Array<Record<string, unknown>> }): { ok: boolean } {
    if (typeof payload.systemPrompt === 'string' && payload.systemPrompt.trim())
      this.runtimeSystemPrompt = payload.systemPrompt.trim().slice(0, MAX_RUNTIME_SYSTEM_PROMPT_CHARS)
    if (Array.isArray(payload.tools) && payload.tools.length > 0) {
      const incoming = payload.tools.map(tool => JSON.parse(JSON.stringify(tool)) as Record<string, unknown>)
      const toolNameOf = (tool: Record<string, unknown>): string => {
        const fn = tool.function
        if (fn && typeof fn === 'object' && !Array.isArray(fn) && typeof (fn as Record<string, unknown>).name === 'string')
          return (fn as Record<string, unknown>).name as string
        return typeof tool.name === 'string' ? tool.name : ''
      }
      if (this.runtimeTools && incoming.length < this.runtimeTools.length) {
        const existingNames = new Set(this.runtimeTools.map(toolNameOf).filter(Boolean))
        const incomingNames = incoming.map(toolNameOf)
        const isStrictSubset = incomingNames.length > 0 && incomingNames.every(name => Boolean(name) && existingNames.has(name))
        if (isStrictSubset)
          return { ok: true }
      }
      this.runtimeTools = incoming
    }
    return { ok: true }
  }

  getTaskState(): { taskState: StructuredTaskState, formattedSummary: string, naturalFactSummary?: string, hasPendingWrite: boolean } {
    const taskState = this.store.getTaskState()
    const activePending = this.store.getActivePending()
    const skeleton = buildHostFactSkeletonFromTaskState(taskState, activePending)
    const naturalFactSummary = skeleton ? formatHostFactSkeletonForPrompt(skeleton) : undefined
    return {
      taskState,
      formattedSummary: this.store.formatStructuredTaskSummary(),
      ...(naturalFactSummary ? { naturalFactSummary } : {}),
      hasPendingWrite: Boolean(activePending),
    }
  }

  readEvidence(evidenceId: string, offset?: number, maxChars?: number): DualPathReadEvidenceResponse {
    return this.vault.read(evidenceId, offset, maxChars)
  }

  getTaskId() {
    return this.taskId
  }

  beginInventory(requestId: string, directories: readonly string[]) {
    if (!requestId || this.request === fingerprint(requestId))
      throw new Error('Inventory must be registered before the first decision')
    const inventory = new DirectoryInventory(directories)
    this.activate(requestId)
    this.inventory = inventory
  }

  async checkInventory(requestId: string): Promise<InventoryCheck> {
    const blocked: InventoryCheck = { status: 'blocked', outstanding: [], text: 'The request changed or an unresolved operation is pending; inventory completion cannot be confirmed.' }
    const task = this.inventory
    if (!task || this.request !== fingerprint(requestId) || this.store.getActivePending())
      return blocked
    const revision = this.store.getRevision().throughSeq
    const result = await task.check()
    if (task !== this.inventory || this.store.getActivePending() || revision !== this.store.getRevision().throughSeq)
      return blocked
    return result
  }

  async checkCompletion(requestId: string): Promise<CompletionCheck> {
    const requestHash = fingerprint(requestId)
    if (this.inventory && this.request !== requestHash)
      return { status: 'blocked', text: 'The request changed; the completion status of this turn cannot be confirmed.' }
    const activePending = this.store.getActivePending()
    if (!this.inventory && !activePending && this.request !== requestHash)
      this.activate(requestId)
    const inventoryCheck = this.inventory ? await this.checkInventory(requestId) : undefined
    const result = evaluateGeneralCompletion({
      inventoryCheck,
      activePending,
      taskState: this.store.getTaskState(),
      turnMutations: this.turnMutations,
      turnVerificationsAfterLastMutation: this.turnVerificationsAfterLastMutation,
      nudgesIssued: this.nudgesIssued,
    })
    if (result.status === 'incomplete')
      this.nudgesIssued += 1
    if (result.status === 'verified') {
      this.taskVerified = true
      this.flushEpisode()
    }
    return result
  }

  async call(tool: string, payload: ElectronMcpCallToolPayload, dispatch: (settle: (result: ElectronMcpCallToolResult) => void) => Promise<ElectronMcpCallToolResult>, proposal?: ModelProposal) {
    if (!payload.requestId)
      throw new Error('Missing registered request')
    const readOnlyTerminal = tool === 'terminal_exec' && isReadOnlyTerminalCommand(payload.arguments)
    const write = tool === 'computer_act' || (tool === 'terminal_exec' && !readOnlyTerminal)
    const request = this.taskId !== undefined
      ? this.activate(this.taskId, payload.requestId)
      : this.activate(payload.requestId)
    const key = fingerprint([request, payload.attribution?.toolCallId, tool, payload.arguments])
    const scope = this.store.getScope()
    const pendingWrite = write && this.store.getActivePending()
    if (pendingWrite || (this.inventory && !this.inventory.allows(tool, payload.arguments))) {
      const blocker = pendingWrite ? 'pending_write_locked' : 'outside_inventory'
      const text = pendingWrite
        ? 'A prior action in this chat is in flight or its result is unknown. Inspect the current state. Do not repeat it.'
        : 'Only the registered read-only directory listings are available for this inventory.'
      return {
        dispatchOutcome: 'failed_before_dispatch' as const,
        decisionEvidence: { blocker },
        isError: true,
        content: [{ type: 'text', text }],
        structuredContent: { status: 'blocked', reasonCode: blocker, hostReceipt: receipt('not_sent', 'not_attempted', blocker) },
      }
    }
    const revisionBeforeCall = this.store.getRevision()
    const summary = this.compact.getAppliedSummary({
      scope,
      intentRevision: revisionBeforeCall.intent,
      preferenceRevision: revisionBeforeCall.preference,
    })
    // Persist before crossing the process boundary, including while an approval is open.
    if (write)
      this.store.beginPendingOperation({ targetId: this.session, snapshotId: key, expectedVersion: 0, waitFor: 'dispatch' })
    let recorded: VerifiedExecutionReceipt | undefined
    let recordedEvidenceId: string | undefined
    let matchedLibraryHint: LibraryMatchResult | undefined
    const isMutation = tool === 'computer_act' || (tool === 'terminal_exec' && !isReadOnlyTerminalCommand(payload.arguments))
    const isVerification = tool === 'computer_verify' || tool === 'computer_observe' || (tool === 'terminal_exec' && isReadOnlyTerminalCommand(payload.arguments))
    const settle = (result: ElectronMcpCallToolResult) => {
      if (recorded)
        return
      const pending = this.store.getActivePending()
      const outcome = chatReceipt(tool, result, pending)
      recorded = outcome
      const rawResultText = extractResultText(result)
      const evidenceId = this.vault.append({
        tool,
        argsSummary: summarizeArgsMetadata(payload.arguments),
        resultText: rawResultText,
        outcome: outcome.outcome,
        reasonCode: outcome.reasonCode,
      })
      recordedEvidenceId = evidenceId
      const metadataSummary = summarizeToolMetadata(tool, result, outcome)
      let digest: string | undefined
      if (!this.inventory)
        digest = evidenceDigest(tool, result, outcome)
      else if (this.request === request && outcome.dispatch === 'sent')
        digest = this.inventory.observe(result, payload.arguments?.cwd)
      const dataStatus = typeof result.structuredContent?.status === 'string' ? result.structuredContent.status : undefined
      const isPolicyRefusal = outcome.reasonCode === 'approval_not_granted' || outcome.reasonCode === 'approval_pending'
      const isFailure = Boolean(result.isError) || outcome.dispatch !== 'sent' || outcome.outcome === 'mismatch' || dataStatus === 'failed'
      const isModelFailure = isFailure && !isPolicyRefusal
      const blocker = isFailure ? outcome.reasonCode : undefined
      if (this.request === request && (outcome.dispatch === 'sent' || outcome.dispatch === 'unknown')) {
        if (isMutation) {
          this.turnMutations += 1
          this.turnVerificationsAfterLastMutation = 0
        }
        else if (isVerification && !isFailure && outcome.dispatch === 'sent') {
          this.turnVerificationsAfterLastMutation += 1
        }
      }
      if (write)
        this.store.settlePendingOperation({ ...outcome, snapshotId: key })
      else if (tool === 'computer_verify' && outcome.outcome === 'verified' && pending && outcome.executionId)
        this.store.settlePendingOperation(outcome)
      if (isFailure) {
        if (isModelFailure)
          this.taskHadFailure = true
        this.store.recordFailedAttempt({
          tool,
          reasonCode: outcome.reasonCode,
          errorSummary: metadataSummary,
          evidenceId,
        })
        const redactedFailedArgsRaw = redactValue(payload.arguments ?? {}).value
        const failedArgs = record(redactedFailedArgsRaw) ? redactedFailedArgsRaw : {}
        const failedRawBlock = `<tool_call>\n${JSON.stringify({ name: tool, arguments: failedArgs })}\n</tool_call>`
        if (this.library) {
          const isUnknownOutcome = outcome.dispatch === 'unknown'
            || outcome.reasonCode === 'outcome_unknown'
            || result.structuredContent?.doNotReplay === true
          let structuredText = ''
          if (result.structuredContent !== undefined) {
            try {
              structuredText = JSON.stringify(result.structuredContent)
            }
            catch {
              structuredText = ''
            }
          }
          const errorText = [rawResultText, structuredText].filter(Boolean).join('\n')
          matchedLibraryHint = this.library.matchForError({
            tool,
            command: typeof payload.arguments?.command === 'string' ? payload.arguments.command : undefined,
            args: payload.arguments,
            errorText,
            reasonCode: outcome.reasonCode,
            isUnknownOutcome,
          })
          if (matchedLibraryHint && !isUnknownOutcome) {
            this.pendingLibraryRescue = {
              cardId: matchedLibraryHint.card.id,
              failedTool: tool,
              failedRawBlock,
            }
          }
        }
      }
      else {
        this.store.recordTaskFinding({
          tool,
          summary: metadataSummary,
          evidenceId,
          verified: outcome.outcome === 'verified',
        })
      }
      this.taskToolCallCount += 1
      this.taskToolsUsed.add(tool)
      if (proposal?.path === 'host-deterministic')
        this.taskSidecarRecoveryCount += 1
      const compactLine = isFailure
        ? `[${evidenceId}] ${tool} FAIL ${outcome.reasonCode}: ${metadataSummary}`
        : `[${evidenceId}] ${tool} ${outcome.outcome}: ${metadataSummary}`
      const isOversizedTerminalForSft = tool === 'terminal_exec' && (
        isDriveRootCwd(payload.arguments?.cwd)
        || result.structuredContent?.stdoutTruncated === true
        || (record(result.structuredContent?.result) && result.structuredContent.result.stdoutTruncated === true)
        || rawResultText.length > MAX_SFT_TERMINAL_RESULT_CHARS
      )
      const isVerifiedReadOnly = !isFailure
        && outcome.dispatch === 'sent'
        && Boolean(digest)
        && (tool === 'computer_observe'
          || (tool === 'terminal_exec' && isReadOnlyTerminalCommand(payload.arguments) && !isOversizedTerminalForSft)
          || (tool === 'computer_verify' && result.structuredContent?.windowState === 'matched'))
      const isVerifiedBusiness = !isFailure && outcome.dispatch === 'sent' && outcome.outcome === 'verified'
      const isDeliveredComputerAct = tool === 'computer_act' && !isFailure && outcome.dispatch === 'sent'
      if (isMutation)
        this.taskHadMutation = true
      if (isVerifiedReadOnly)
        this.taskCompletedReadOnly = true
      if (isVerifiedBusiness)
        this.taskVerified = true
      if ((isVerifiedReadOnly || isVerifiedBusiness || isDeliveredComputerAct) && this.pendingLibraryRescue) {
        this.taskLibraryRescued = true
        this.taskSidecarRecoveryCount += 1
        this.library?.recordRescue(this.pendingLibraryRescue.cardId)
        if (!this.lastRejectedCompletion && this.pendingLibraryRescue.failedRawBlock)
          this.lastRejectedCompletion = this.pendingLibraryRescue.failedRawBlock
        this.pendingLibraryRescue = undefined
      }
      if (tool === 'computer_observe' && isVerifiedReadOnly) {
        const redactedObserveText = redactSftText(rawResultText || '[Desktop Observe] foreground window observed.').slice(0, 1_200)
        this.lastObserveToolMessage = JSON.stringify({
          dispatchOutcome: 'response_received',
          content: [{ type: 'text', text: redactedObserveText }],
          structuredContent: {
            hostReceipt: {
              dispatch: outcome.dispatch,
              outcome: outcome.outcome,
              reasonCode: outcome.reasonCode,
              text: outcome.reasonCode,
            },
            ...(evidenceId ? { evidenceId } : {}),
          },
        })
      }
      if (tool === 'terminal_exec' && isVerifiedReadOnly) {
        const redactedTerminalText = redactSftText(rawResultText || '[Terminal Exec] read-only command completed.').slice(0, 800)
        this.lastTerminalToolMessage = JSON.stringify({
          dispatchOutcome: 'response_received',
          content: [{ type: 'text', text: redactedTerminalText }],
          structuredContent: {
            hostReceipt: {
              dispatch: outcome.dispatch,
              outcome: outcome.outcome,
              reasonCode: outcome.reasonCode,
              text: outcome.reasonCode,
            },
            ...(evidenceId ? { evidenceId } : {}),
          },
        })
      }
      if (isDeliveredComputerAct) {
        const redactedActionText = redactSftText(rawResultText || '[Computer Act] action delivered.').slice(0, 800)
        const serializedActionResult = JSON.stringify({
          dispatchOutcome: 'response_received',
          content: [{ type: 'text', text: redactedActionText }],
          structuredContent: {
            hostReceipt: {
              dispatch: outcome.dispatch,
              outcome: outcome.outcome,
              reasonCode: outcome.reasonCode,
              text: outcome.reasonCode,
            },
            ...(evidenceId ? { evidenceId } : {}),
          },
        })
        this.taskActionToolResults.push({ tool, result: serializedActionResult })
        if (this.taskActionToolResults.length > 8)
          this.taskActionToolResults.shift()
      }
      const sftUserSource = this.store.getTaskState().goal || this.lastUserText
      let sftSample: VerifiedSftTrajectorySample | undefined
      if ((isVerifiedReadOnly || isVerifiedBusiness || isDeliveredComputerAct) && sftUserSource) {
        const redactedUserText = redactSftText(sftUserSource)
        const redactedSystemText = this.runtimeSystemPrompt
          ? redactSftText(this.runtimeSystemPrompt)
          : 'You are AIRI local assistant. Call verified read-only desktop and terminal tools directly without guessing.'
        const redactedArgsRaw = redactValue(payload.arguments ?? {}).value
        const baseArgs = record(redactedArgsRaw) ? { ...redactedArgsRaw } : {}
        if (tool === 'terminal_exec' && typeof baseArgs.cwd === 'string') {
          const trimmedCwd = baseArgs.cwd.trim()
          if (!trimmedCwd || trimmedCwd === '.')
            delete baseArgs.cwd
        }
        const alignedArgs: Record<string, unknown> = {
          call_summary: typeof baseArgs.call_summary === 'string' && baseArgs.call_summary.trim()
            ? baseArgs.call_summary.trim()
            : (tool === 'terminal_exec'
                ? 'List files in the current directory (read-only)'
                : tool === 'computer_observe'
                  ? 'Observe the current desktop window without a screenshot'
                  : `Verify ${tool} state`),
          call_icon: Array.isArray(baseArgs.call_icon) && baseArgs.call_icon.length > 0
            ? baseArgs.call_icon
            : (tool === 'terminal_exec' ? ['terminal'] : ['app-window']),
          ...baseArgs,
        }
        const rawBlock = `<tool_call>\n${JSON.stringify({ name: tool, arguments: alignedArgs })}\n</tool_call>`
        const stepToolResult = tool === 'computer_observe'
          ? this.lastObserveToolMessage
          : tool === 'terminal_exec'
            ? this.lastTerminalToolMessage
            : this.taskActionToolResults[this.taskActionToolResults.length - 1]?.result
        const lastStep = this.taskVerifiedSteps[this.taskVerifiedSteps.length - 1]
        const isConsecutiveDuplicate = Boolean(
          lastStep
          && lastStep.name === tool
          && JSON.stringify(lastStep.arguments) === JSON.stringify(alignedArgs),
        )
        if (!isConsecutiveDuplicate) {
          this.taskVerifiedSteps.push({
            name: tool,
            arguments: alignedArgs,
            rawBlock,
            ...(stepToolResult ? { toolResult: stepToolResult } : {}),
          })
          if (this.taskVerifiedSteps.length > 8)
            this.taskVerifiedSteps.shift()
        }
        const rejectedCompletion = this.lastRejectedCompletion
        this.lastRejectedCompletion = undefined
        sftSample = {
          messages: [
            { role: 'system', content: redactedSystemText },
            { role: 'user', content: redactedUserText },
          ],
          completion: this.taskVerifiedSteps.map(s => s.rawBlock).join('\n'),
          steps: this.taskVerifiedSteps.map(s => ({
            name: s.name,
            rawBlock: s.rawBlock,
            ...(s.toolResult ? { toolResult: s.toolResult } : {}),
          })),
          ...(rejectedCompletion ? { rejectedCompletion } : {}),
          ...(this.runtimeTools ? { tools: this.runtimeTools } : {}),
          ...(this.lastObserveToolMessage ? { observeToolResult: this.lastObserveToolMessage } : {}),
          ...(this.lastTerminalToolMessage ? { terminalToolResult: this.lastTerminalToolMessage } : {}),
          ...(this.taskActionToolResults.length > 0 ? { actionToolResults: [...this.taskActionToolResults] } : {}),
          origin: this.taskDelegationCount > 0 ? 'external_advice' : (isVerifiedBusiness ? 'verified_exec' : 'local_first_pass'),
          stratum: 'tool_verified',
        }
      }
      if (isVerifiedBusiness || isVerifiedReadOnly || isModelFailure)
        this.flushEpisode()
      const observation = this.record(tool, request, key, outcome, digest, proposal, compactLine, sftSample)
      result.decisionEvidence = observation.stale ? {} : { digest: observation.digest, blocker }
    }
    let result: ElectronMcpCallToolResult
    try {
      result = await dispatch(settle)
    }
    catch {
      result = { dispatchOutcome: 'outcome_unknown', isError: true, content: [{ type: 'text', text: 'MCP response lost. Inspect the current state before continuing.' }] }
    }
    const deferred = tool === 'terminal_exec' && result.structuredContent?.status === 'approval_required' && result.structuredContent?.approval === 'manual'
    if (!deferred)
      settle(result)
    else
      result.decisionEvidence = { blocker: 'approval_pending' }
    if (tool === 'computer_observe' && this.stripImagesForTextOnly?.() && Array.isArray(result.content)) {
      result = {
        ...result,
        content: result.content.map(part =>
          part.type === 'image'
            ? { type: 'text' as const, text: '[screenshot omitted for text-only local model]' }
            : part,
        ),
      }
    }
    if ((tool === 'terminal_exec' || tool === 'computer_observe') && this.stripImagesForTextOnly?.() && Array.isArray(result.content)) {
      result = {
        ...result,
        content: capTerminalContentForLocalContext(result.content, recordedEvidenceId),
      }
    }
    // Append the error-triggered library hint AFTER truncation so local context caps never clip it away.
    if (!deferred && matchedLibraryHint) {
      const existingContent = Array.isArray(result.content) ? result.content : []
      result = {
        ...result,
        content: [
          ...existingContent,
          { type: 'text' as const, text: matchedLibraryHint.formattedHint },
        ],
      }
    }
    const baseStructured = this.stripImagesForTextOnly?.()
      ? compactStructuredContentForLocalContext(result.structuredContent)
      : result.structuredContent
    result.structuredContent = {
      ...baseStructured,
      hostReceipt: deferred ? chatReceipt(tool, result) : recorded,
      ...(recordedEvidenceId ? { evidenceId: recordedEvidenceId } : {}),
      ...(summary && this.request === request ? { priorToolSummary: summary.text } : {}),
      ...(!deferred && matchedLibraryHint
        ? {
            libraryHint: {
              cardId: matchedLibraryHint.card.id,
              title: matchedLibraryHint.card.title,
              lane: matchedLibraryHint.card.lane,
              source: matchedLibraryHint.card.source,
            },
          }
        : {}),
    }
    return result
  }

  private record(tool: string, request: string, key: string, outcome: VerifiedExecutionReceipt, digest?: string, proposal?: ModelProposal, compactLine?: string, sftSample?: VerifiedSftTrajectorySample) {
    const fact = compactLine ?? [tool, outcome.dispatch, outcome.outcome, outcome.reasonCode].join(' ')
    const observation = this.store.recordObservation({ source: 'receipt', targetId: this.session, ref: key, fact, digest, stale: this.request !== request })
    const revision = this.store.getRevision()
    const firstProposal: ModelProposal = proposal
      ? { ...proposal, raw: proposal.candidateKey }
      : { candidateKey: tool, raw: tool, path: 'chat', adapterActive: false, latencyMs: 0 }
    const origin: EvidenceOrigin = firstProposal.path === 'host-deterministic'
      ? 'host_correction'
      : outcome.outcome === 'verified'
        ? 'verified_exec'
        : outcome.dispatch === 'not_sent'
          ? 'unobserved'
          : (firstProposal.path === 'open-local' || firstProposal.path === 'closed-api')
              ? 'local_first_pass'
              : 'unobserved'
    this.replay.record({
      turnSeq: revision.throughSeq,
      weekId: getIsoWeekId(),
      attemptId: this.currentAttemptId(),
      inputFingerprint: key,
      path: firstProposal.path,
      firstProposal,
      hostHandling: firstProposal.path === 'host-deterministic' ? 'deterministic_recovery' : 'pass',
      dispatchedCandidateKey: outcome.dispatch === 'sent' ? firstProposal.candidateKey : undefined,
      receipt: outcome,
      ...(sftSample ? { sftSample } : {}),
      origin,
      preferenceRevision: revision.preference,
      recordedAt: new Date().toISOString(),
    }, this.session)
    if (this.request === request) {
      this.prefix.set(key, fact)
      if (this.prefix.size > 12) {
        const oldest = this.prefix.keys().next().value
        if (oldest)
          this.prefix.delete(oldest)
      }
      if (this.prefix.size >= 4) {
        this.compact.schedule({
          scope: this.store.getScope(),
          intentRevision: revision.intent,
          preferenceRevision: revision.preference,
          prefixItems: [...this.prefix.values()],
          coveredThroughSeq: revision.throughSeq,
        })
      }
    }
    return observation
  }
}

export class ChatTools {
  private readonly sessions = new Map<string, ChatSession>()
  current?: ChatSession

  constructor(
    private readonly root: string,
    private readonly summarize: Summarize,
    private readonly replay: StratifiedReplayBuffer,
    private readonly stripImagesForTextOnly?: () => boolean,
    private readonly getEpisodeContext?: () => ChatEpisodeContext,
    private readonly onEpisode?: (episode: DualPathAutonomyEpisode) => void,
    private readonly library?: OperationalLibrary,
  ) {}

  forSession(sessionId: string) {
    const session = this.peekSession(sessionId)
    this.current = session
    return session
  }

  peekSession(sessionId: string) {
    const id = fingerprint(sessionId)
    let session = this.sessions.get(id)
    if (!session) {
      session = new ChatSession(
        this.root,
        id,
        this.summarize,
        this.replay,
        this.stripImagesForTextOnly,
        this.getEpisodeContext,
        this.onEpisode,
        this.library,
      )
      this.sessions.set(id, session)
    }
    return session
  }

  revokePreferenceAll(reason?: string): number {
    let maxRevision = 0
    for (const session of this.sessions.values()) {
      const rev = session.store.bumpPreferenceRevision(reason)
      session.compact.onIntentOrPrefixChanged({
        scope: session.store.getScope(),
        intentRevision: rev.intent,
        preferenceRevision: rev.preference,
      })
      maxRevision = Math.max(maxRevision, rev.preference)
    }
    return maxRevision
  }
}

interface ToolCallingProvider extends ModelPathProvider {
  proposeToolCall: (
    messages: Array<{ role: 'system' | 'user' | 'assistant', content: string }>,
    tools?: OpenLocalToolDefinition[],
    maxNewTokens?: number,
    signal?: AbortSignal,
    options?: { purpose?: 'action_selection' | 'chat' | 'compact' | 'fact_check' | 'escalation', enablePrefAdapter?: boolean },
  ) => Promise<OpenLocalChatToolsResponse>
}

function hasToolCalling(provider: ModelPathProvider): provider is ToolCallingProvider {
  return 'proposeToolCall' in provider && typeof (provider as ToolCallingProvider).proposeToolCall === 'function'
}

function parseToolArgs(rawArgs: unknown): Record<string, unknown> | undefined {
  if (record(rawArgs))
    return rawArgs
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs) as unknown
      return record(parsed) ? parsed : undefined
    }
    catch {
      return undefined
    }
  }
  return undefined
}

function extractToolCall(response: OpenLocalChatToolsResponse): { name?: string, arguments?: Record<string, unknown> } {
  const firstCall = response.toolCalls?.[0]
  if (firstCall && typeof firstCall === 'object') {
    if (typeof firstCall.name === 'string' && firstCall.name.trim())
      return { name: firstCall.name.trim(), arguments: parseToolArgs(firstCall.arguments) }
    const fn = firstCall.function
    if (fn && typeof fn === 'object') {
      const fnRecord = fn as Record<string, unknown>
      if (typeof fnRecord.name === 'string' && fnRecord.name.trim())
        return { name: fnRecord.name.trim(), arguments: parseToolArgs(fnRecord.arguments) }
    }
  }
  const raw = `${response.text ?? ''}\n${response.raw ?? ''}`
  const match = raw.match(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/)
  if (match?.[1]) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>
      if (typeof parsed.name === 'string' && parsed.name.trim())
        return { name: parsed.name.trim(), arguments: parseToolArgs(parsed.arguments) }
    }
    catch {
      return {}
    }
  }
  return {}
}

/** Providers can select a key or emit a native tool call. Only the registered chat call owns the arguments and approval. */
export async function runChatStep(
  session: ChatSession,
  payload: DualPathStepPayload,
  provider: ModelPathProvider,
  call: (tool: ElectronMcpCallToolPayload, proposal: ModelProposal) => Promise<ElectronMcpCallToolResult>,
  signal?: AbortSignal,
  options?: { freeToolCallingMode?: boolean },
): Promise<DualPathStepResponse> {
  const { store, compact } = session
  const activePath = provider.kind
  const freeToolCallingMode = options?.freeToolCallingMode ?? true
  if (!payload.requestId)
    throw new Error('Missing registered request')
  if (payload.taskId)
    session.activate(payload.taskId, payload.requestId)
  else
    session.activate(payload.requestId)
  if (payload.userStance)
    session.recordUserStance(payload.userStance)
  const revision = store.getRevision()
  const keys = new Set<string>()
  const candidates = payload.candidates.map(({ key, label, actionKind, toolName }) => {
    if (!key || keys.has(key))
      throw new Error('Each tool proposal needs a unique key')
    keys.add(key)
    const read = toolName === 'computer_observe' || toolName === 'computer_verify'
    const write = toolName === 'computer_act' || toolName === 'terminal_exec'
    if ((!read || actionKind !== 'observe') && (!write || actionKind !== 'mutate') && (actionKind !== 'clarify' || toolName))
      throw new Error('Unsupported chat tool or action kind')
    return { key, label, actionKind, toolName }
  })
  const pending = store.getActivePending()
  if (pending) {
    // Only an unambiguous read can proceed while a previous dispatch is unresolved.
    const reads = payload.candidates.filter(c => c.actionKind === 'observe')
    if (reads.length !== 1)
      return { ok: false, activePath, dispatched: false, reason: 'pending_write_locked' }
    signal?.throwIfAborted()
    const { key, toolName, args } = reads[0]
    const result = await call({ name: `${bundledTerminalServerName}::${toolName}`, arguments: args }, {
      path: 'host-deterministic',
      candidateKey: key,
      raw: key,
      adapterActive: false,
      latencyMs: 0,
    })
    const outcome = chatReceipt(toolName!, result, pending)
    return { ok: true, activePath, hostHandling: 'deterministic_recovery', candidateKey: key, dispatched: outcome.dispatch === 'unknown' ? undefined : outcome.dispatch === 'sent', receipt: outcome }
  }
  const summary = compact.getAppliedSummary({
    scope: store.getScope(),
    intentRevision: revision.intent,
    preferenceRevision: revision.preference,
  })
  const useNativeToolCall = activePath === 'open-local' && freeToolCallingMode && hasToolCalling(provider)
  const snapshot = store.buildDecisionSnapshot({
    systemPrompt: payload.systemPrompt,
    userPrompt: activePath === 'open-local' && !useNativeToolCall
      ? [payload.userPrompt, summary?.text, ...candidates.map(c => `${c.key}: ${c.label}`)].filter(Boolean).join('\n')
      : payload.userPrompt,
    candidates,
    appliedSummary: summary,
    userStance: payload.userStance,
    evidenceRefs: new Set(session.prefix.keys()),
  })
  let proposal: ModelProposal
  if (useNativeToolCall) {
    const startedAt = performance.now()
    const toolNameCounts = new Map<string, number>()
    for (const c of payload.candidates) {
      if (c.toolName)
        toolNameCounts.set(c.toolName, (toolNameCounts.get(c.toolName) ?? 0) + 1)
    }
    const candidateByExposedName = new Map<string, DualPathStepPayload['candidates'][number]>()
    const tools: OpenLocalToolDefinition[] = []
    for (const [idx, c] of payload.candidates.entries()) {
      if (!c.toolName)
        continue
      const shared = (toolNameCounts.get(c.toolName) ?? 0) > 1
      let exposedName = c.toolName
      if (shared) {
        const sanitizedKey = c.key.replace(/[^\w-]/g, '_')
        exposedName = `${c.toolName}__${sanitizedKey}`
        if (candidateByExposedName.has(exposedName))
          exposedName = `${exposedName}__${idx}`
      }
      candidateByExposedName.set(exposedName, c)
      tools.push({
        type: 'function',
        function: {
          name: exposedName,
          description: shared ? `[${c.key}] ${c.label}` : c.label,
          parameters: shared
            ? {
                type: 'object',
                properties: {
                  candidateKey: { type: 'string', enum: [c.key] },
                },
                additionalProperties: true,
              }
            : { type: 'object', additionalProperties: true },
        },
      })
    }
    const messages: Array<{ role: 'system' | 'user' | 'assistant', content: string }> = [
      { role: 'system', content: payload.systemPrompt },
      { role: 'user', content: [payload.userPrompt, summary?.text].filter(Boolean).join('\n') },
    ]
    const toolResponse = await provider.proposeToolCall(messages, tools, undefined, signal, {
      purpose: 'action_selection',
      enablePrefAdapter: false,
    })
    signal?.throwIfAborted()
    const toolCall = extractToolCall(toolResponse)
    let matched: DualPathStepPayload['candidates'][number] | undefined
    if (toolCall.name) {
      matched = candidateByExposedName.get(toolCall.name)
      if (!matched && typeof toolCall.arguments?.candidateKey === 'string') {
        const requestedKey = toolCall.arguments.candidateKey
        matched = payload.candidates.find(c => c.key === requestedKey && (!toolCall.name || c.toolName === toolCall.name))
      }
      if (!matched && (toolNameCounts.get(toolCall.name) ?? 0) > 1)
        return { ok: false, activePath, dispatched: false, reason: 'ambiguous_tool_call' }
    }
    else {
      matched = payload.candidates.find(c => c.actionKind === 'clarify')
    }
    if (!matched)
      return { ok: false, activePath, dispatched: false, reason: 'unmatched_tool_call' }
    proposal = {
      path: 'open-local',
      candidateKey: matched.key,
      raw: typeof toolResponse.raw === 'string' ? toolResponse.raw : (toolResponse.text ?? toolCall.name ?? matched.key),
      adapterActive: Boolean(toolResponse.prefAdapterActive ?? toolResponse.adapterActive ?? false),
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
    }
  }
  else {
    proposal = await provider.propose(snapshot, signal)
    signal?.throwIfAborted()
  }
  const candidate = payload.candidates.find(c => c.key === proposal.candidateKey)
  const gate = store.canExecuteCandidate(snapshot, proposal.candidateKey)
  if (!gate.allowed || !candidate || store.getRevision().throughSeq !== revision.throughSeq || store.getActivePending())
    return { ok: false, activePath, dispatched: false, reason: gate.reason ?? 'stale_proposal' }
  const step = { ok: true, activePath, candidateKey: candidate.key, adapterActive: proposal.adapterActive, hostHandling: gate.handling }
  if (!candidate.toolName)
    return { ...step, dispatched: false, reason: 'clarify' }
  const result = await call({ name: `${bundledTerminalServerName}::${candidate.toolName}`, arguments: candidate.args }, proposal)
  const outcome = chatReceipt(candidate.toolName, result)
  const dispatched = outcome.dispatch === 'unknown' ? undefined : outcome.dispatch === 'sent'
  return { ...step, dispatched, dispatchedCandidateKey: dispatched ? candidate.key : undefined, receipt: outcome }
}
