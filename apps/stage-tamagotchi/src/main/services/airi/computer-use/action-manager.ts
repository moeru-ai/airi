/**
 * Main-owned PendingAction store and Minimal Approval Contract.
 * Enforces single-use atomic consumption, parameter matching, attribution verification,
 * and conservative target-binding preconditions.
 */

import type { ChatDelivery, ChatRequestInput } from '@proj-airi/stage-shared/chat-request'
import type { TerminalSnapshot } from '@proj-airi/stage-shared/terminal-approval'

import type { ElectronMcpRendererReceipt } from '../../../../shared/eventa'
import type { ExecutionState } from '../../../../shared/eventa/computer-use'
import type { ApprovalGrantDetails } from '../../../../shared/eventa/terminal-approval'
import type { InvocationAttribution } from './attribution'

import { randomUUID } from 'node:crypto'

import { chatRequestSchema } from '@proj-airi/stage-shared/chat-request'
import { terminalSnapshotSchema } from '@proj-airi/stage-shared/terminal-approval'

import * as v from 'valibot'

import { validateAttribution } from './attribution'
import { classifyAuvCommand } from './classifier'

export type { ExecutionState }

export type PendingActionStatus
  = | 'pending'
    | 'approved'
    | 'rejected'
    | 'consumed'
    | 'cancelled'
    | 'expired'

export interface PendingActionSettlement {
  outcome: 'success' | 'failed'
  executionState: ExecutionState
  exitCode?: number
  error?: string
  settledAt: number
}

export interface PendingAction {
  /** Unique action ID */
  id: string
  /** Renderer request correlation plus the independently observed Electron source. */
  attribution: InvocationAttribution
  /** Immutable arguments frozen at registration */
  argv: readonly string[]
  /** Command name (e.g. 'input.clickPoint', 'window.clickText') */
  command: string
  /** Resolved target (e.g. 'app:notepad', 'window:1234'), if specified */
  target?: string
  /** Current approval / consumption lifecycle status */
  status: PendingActionStatus
  createdAt: number
  expiresAt: number
  settlement?: PendingActionSettlement
  /** Present only for an exact prepared Terminal operation. Native AUV approvals cannot acquire this authority. */
  terminal?: { serverName: string, snapshot: TerminalSnapshot, noticeHandled?: true }
}

/** Main-issued origin of a submitted Runtime request. Session and turn remain captured routing labels, not authenticated accounts. */
export interface ChatRequest extends ChatRequestInput {
  id: string
  senderWebContentsId: number
  createdAt: number
  expiresAt: number
  closed: boolean
  cancelled: boolean
}

interface ActionExecution {
  argv: readonly string[]
  attribution: InvocationAttribution
  kind?: 'terminal'
}

/**
 * Commands that inject user input (clicks, keys, mouse, text) into the OS.
 * These commands MUST be bound to an explicit target window/app to prevent
 * accidental foreground divergence into arbitrary windows.
 */
const MUTATING_INPUT_COMMANDS = new Set<string>([
  'input.clickPoint',
  'input.typeText',
  'input.pasteText',
  'input.key',
  'input.keys',
  'input.pressKeys',
  'input.holdKeys',
  'input.keyboard',
  'input.moveMouse',
  'input.scrollPoint',
  'input.drag',
  'input.scroll',
  'input.scrollUntil',
  'input.focusText',
  'input.axFocusText',
  'screen.clickText',
  'window.clickText',
])

/**
 * Extracts explicit target from command argv.
 * Matches '--target <val>', '--target=<val>', or 'app.activate <app>'.
 */
export function extractTarget(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (item === '--target' && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
      return argv[i + 1]
    }
    if (item.startsWith('--target=')) {
      const val = item.slice('--target='.length)
      if (val.length > 0)
        return val
    }
  }

  // app.activate takes the target app as the next positional parameter: ['invoke', 'app.activate', '<target>']
  if (argv[0] === 'invoke' && argv[1] === 'app.activate' && argv[2] && !argv[2].startsWith('-')) {
    return argv[2]
  }

  return undefined
}

/**
 * Verifies execution preconditions based on concrete command type.
 * Rejects unbound foreground input mutations to eliminate window-switch race conditions.
 */
export function verifyExecutionPreconditions(command: string, argv: readonly string[]): { target?: string } {
  const target = extractTarget(argv)

  if (MUTATING_INPUT_COMMANDS.has(command) && !target) {
    throw new Error(
      `Precondition failed: Mutating operation '${command}' is rejected: operation is unbound from an explicit target window or app (--target is required).`,
    )
  }

  // A CLI flag alone does not prove that Windows input is delivered to that target.
  // Keep input closed until the executor supplies a target-bound execution contract.
  if (MUTATING_INPUT_COMMANDS.has(command))
    throw new Error(`Target-bound input execution is not enabled for '${command}'.`)

  return { target }
}

/**
 * Owns approval state. Actions remain approved and cancellable through daemon readiness until Host dispatch consumes them.
 * Consumed actions never regain approval and accept exactly one execution settlement.
 * All public records are detached snapshots. Source, session, turn, call and arguments bind each approval.
 */
export type TurboLane = 'terminal' | 'computer_use'
export type SessionApprovalMode = 'ask' | 'auto' | 'full'

/** Auto stands in for the user only until this deadline, then the lane returns to Ask. */
export const AUTO_GRANT_TTL_MS = 30 * 60_000
/** One Auto grant can review many turns. The map drops the oldest card past this size. */
const AUTO_REVIEW_CACHE_MAX = 256

const GRANT_REVOKE_MESSAGES: Record<TurboLane, string> = {
  terminal: 'Terminal approval was turned off before dispatch.',
  computer_use: 'Computer Use approval was turned off before dispatch.',
}

interface StoredGrant {
  mode: 'auto' | 'full'
  controller: AbortController
  expiresAt?: number
  expiryTimer?: ReturnType<typeof setTimeout>
  workspaceRoot?: string
  frozenAppName?: string
  reviewCache: Map<string, 'allow' | 'refuse'>
}

export class PendingActionManager {
  private actions = new Map<string, PendingAction>()
  private requests = new Map<string, { record: ChatRequest, cancel: AbortController, deliveries?: Map<string, string | null> }>()
  private grants: Record<TurboLane, Map<number, Map<string, StoredGrant>>> = {
    terminal: new Map(),
    computer_use: new Map(),
  }

  private defaultTtlMs = 60_000 // 60 seconds
  private autoGrantTtlMs = AUTO_GRANT_TTL_MS

  constructor(options?: { defaultTtlMs?: number, autoGrantTtlMs?: number }) {
    if (options?.defaultTtlMs) {
      this.defaultTtlMs = options.defaultTtlMs
    }
    if (options?.autoGrantTtlMs) {
      this.autoGrantTtlMs = options.autoGrantTtlMs
    }
  }

  /** Captures a normal Chat submission before provider startup. The IPC boundary must supply the independently verified Runtime source. */
  registerRequest(input: ChatRequestInput, senderWebContentsId: number): ChatRequest {
    if (!Number.isSafeInteger(senderWebContentsId) || senderWebContentsId <= 0)
      throw new Error('A Host request requires a verified Runtime source.')
    const submitted = v.parse(chatRequestSchema, input)
    const now = Date.now()
    let removedExpiredRequest = false
    for (const { record: request } of this.requests.values()) {
      if (now >= request.expiresAt) {
        this.cancelRequest(request.id, request.senderWebContentsId)
        this.requests.delete(request.id)
        removedExpiredRequest = true
      }
    }
    if (removedExpiredRequest) {
      for (const [id, action] of this.actions) {
        if (action.terminal?.noticeHandled && !this.requests.has(action.terminal.snapshot.requestId))
          this.actions.delete(id)
      }
    }
    if (this.requests.size >= 1024)
      throw new Error('Too many active Host requests.')
    const request: ChatRequest = {
      ...submitted,
      id: `req_${randomUUID().replace(/-/g, '')}`,
      senderWebContentsId,
      createdAt: now,
      expiresAt: now + 15 * 60_000,
      closed: false,
      cancelled: false,
    }
    this.requests.set(request.id, { record: request, cancel: new AbortController() })
    return structuredClone(request)
  }

  /**
   * Returns the live grant for one Runtime and conversation.
   * An Auto grant past its deadline is cleared here, which aborts a review that has not dispatched.
   */
  private liveGrant(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined): StoredGrant | undefined {
    if (senderWebContentsId === undefined)
      return undefined
    const grant = this.grants[lane].get(senderWebContentsId)?.get(sessionId)
    if (!grant)
      return undefined
    if (grant.mode === 'auto' && grant.expiresAt !== undefined && Date.now() >= grant.expiresAt) {
      this.clearGrant(lane, sessionId, senderWebContentsId)
      return undefined
    }
    return grant
  }

  private clearGrant(lane: TurboLane, sessionId: string, senderWebContentsId: number): void {
    const sessions = this.grants[lane].get(senderWebContentsId)
    const grant = sessions?.get(sessionId)
    if (!grant)
      return
    if (grant.expiryTimer)
      clearTimeout(grant.expiryTimer)
    grant.controller.abort(new Error(GRANT_REVOKE_MESSAGES[lane]))
    sessions?.delete(sessionId)
    if (!sessions?.size)
      this.grants[lane].delete(senderWebContentsId)
  }

  /** Ask, Auto, or Full for one lane. A missing or expired grant is Ask. */
  grantMode(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined): SessionApprovalMode {
    return this.liveGrant(lane, sessionId, senderWebContentsId)?.mode ?? 'ask'
  }

  /**
   * Ask, Auto, or Full for one action of a request. A turn that a card started asks for each action, unless the owner let
   * the cards of its recipe keep the mode of the session on this lane. See `chatRequestSchema.origin`.
   */
  modeForRequest(lane: TurboLane, requestId: string, sessionId: string, senderWebContentsId: number | undefined): SessionApprovalMode {
    const origin = this.requests.get(requestId)?.record.origin
    if (origin?.kind === 'card' && !origin.keeps?.includes(lane))
      return 'ask'
    return this.grantMode(lane, sessionId, senderWebContentsId)
  }

  /** Auto returns to Ask at `expiresAt`. */
  grantDetails(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined): ApprovalGrantDetails {
    const grant = this.liveGrant(lane, sessionId, senderWebContentsId)
    if (!grant)
      return { mode: 'ask' }
    return { mode: grant.mode, expiresAt: grant.expiresAt, workspaceRoot: grant.workspaceRoot, appName: grant.frozenAppName }
  }

  /** The Full signal. Auto does not reuse it, because a present signal means the dialog is skipped entirely. */
  turboSignal(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined): AbortSignal | undefined {
    const grant = this.liveGrant(lane, sessionId, senderWebContentsId)
    if (grant?.mode === 'full')
      return grant.controller.signal
  }

  /** The Auto signal, workspace, frozen desktop app, and review memory. Full and Ask have none. */
  autoGrant(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined): { signal: AbortSignal, workspaceRoot?: string, frozenAppName?: string } | undefined {
    const grant = this.liveGrant(lane, sessionId, senderWebContentsId)
    if (grant?.mode !== 'auto')
      return undefined
    return { signal: grant.controller.signal, workspaceRoot: grant.workspaceRoot, frozenAppName: grant.frozenAppName }
  }

  terminalTurboSignal(sessionId: string, senderWebContentsId: number | undefined): AbortSignal | undefined {
    return this.turboSignal('terminal', sessionId, senderWebContentsId)
  }

  computerUseTurboSignal(sessionId: string, senderWebContentsId: number | undefined): AbortSignal | undefined {
    return this.turboSignal('computer_use', sessionId, senderWebContentsId)
  }

  /**
   * Stores one lane grant after the owner agrees to it in the chat.
   * Replacing or clearing a grant aborts reviews and dispatches that have not started.
   * The same mode with the same scope keeps the grant, its reviews, and its dispatches. Auto starts its time again.
   * Command Auto keeps the workspace that was shown in the confirmation.
   */
  setGrant(lane: TurboLane, sessionId: string, senderWebContentsId: number, mode: SessionApprovalMode, options?: { workspaceRoot?: string, frozenAppName?: string }): void {
    const frozenAppName = options?.frozenAppName?.trim()
    const current = this.liveGrant(lane, sessionId, senderWebContentsId)
    if (current?.mode === mode && current.workspaceRoot === options?.workspaceRoot && current.frozenAppName === frozenAppName) {
      if (current.mode === 'auto')
        this.startExpiry(lane, sessionId, senderWebContentsId, current)
      return
    }
    this.clearGrant(lane, sessionId, senderWebContentsId)
    if (mode === 'ask')
      return
    if (mode === 'auto' && lane === 'terminal' && !options?.workspaceRoot)
      throw new Error('Command Auto requires a workspace.')
    if (mode === 'auto' && lane === 'computer_use' && !frozenAppName)
      throw new Error('Computer Use Auto requires a frozen application.')
    const controller = new AbortController()
    const grant: StoredGrant = {
      mode,
      controller,
      reviewCache: new Map(),
      workspaceRoot: options?.workspaceRoot,
      frozenAppName,
    }
    if (mode === 'auto')
      this.startExpiry(lane, sessionId, senderWebContentsId, grant)
    const sessions = this.grants[lane].get(senderWebContentsId) ?? new Map<string, StoredGrant>()
    sessions.set(sessionId, grant)
    this.grants[lane].set(senderWebContentsId, sessions)
  }

  /** Auto returns to Ask when its time ends. A grant that the owner agrees to again starts its time again. */
  private startExpiry(lane: TurboLane, sessionId: string, senderWebContentsId: number, grant: StoredGrant): void {
    clearTimeout(grant.expiryTimer)
    grant.expiresAt = Date.now() + this.autoGrantTtlMs
    grant.expiryTimer = setTimeout(() => {
      this.clearGrant(lane, sessionId, senderWebContentsId)
    }, this.autoGrantTtlMs)
    grant.expiryTimer.unref?.()
  }

  /** A previous review of this exact card during the current Auto grant. */
  cachedReview(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined, card: string): 'allow' | 'refuse' | undefined {
    return this.liveGrant(lane, sessionId, senderWebContentsId)?.reviewCache.get(card)
  }

  /** Remembers a review only while that Auto grant is still current. */
  rememberReview(lane: TurboLane, sessionId: string, senderWebContentsId: number | undefined, card: string, verdict: 'allow' | 'refuse'): void {
    const grant = this.liveGrant(lane, sessionId, senderWebContentsId)
    if (grant?.mode !== 'auto')
      return
    if (!grant.reviewCache.has(card) && grant.reviewCache.size >= AUTO_REVIEW_CACHE_MAX) {
      const oldest = grant.reviewCache.keys().next().value
      if (oldest !== undefined)
        grant.reviewCache.delete(oldest)
    }
    grant.reviewCache.set(card, verdict)
  }

  /** Only Main calls this after a user decision in the native confirmation dialog. */
  setTurbo(lane: TurboLane, sessionId: string, senderWebContentsId: number, enabled: boolean): void {
    this.setGrant(lane, sessionId, senderWebContentsId, enabled ? 'full' : 'ask')
  }

  setTerminalTurbo(sessionId: string, senderWebContentsId: number, enabled: boolean): void {
    this.setTurbo('terminal', sessionId, senderWebContentsId, enabled)
  }

  setComputerUseTurbo(sessionId: string, senderWebContentsId: number, enabled: boolean): void {
    this.setTurbo('computer_use', sessionId, senderWebContentsId, enabled)
  }

  /** Resolves the Host record and rejects replacement labels or execution sources. Closed runs admit no new tools. */
  validateRequest(id: string, attribution: InvocationAttribution, options: { allowClosed?: boolean } = {}): ChatRequest {
    const request = this.requests.get(id)?.record
    if (!request)
      throw new Error(`Unknown Host request '${id}'.`)
    if (request.senderWebContentsId !== attribution.senderWebContentsId
      || request.sessionId !== attribution.sessionId || request.turnId !== attribution.turnId) {
      throw new Error('Host request source or routing labels do not match the original submission.')
    }
    if (request.cancelled)
      throw new Error('Host request was cancelled.')
    if (Date.now() >= request.expiresAt)
      throw new Error('Host request has expired.')
    if (request.closed && !options.allowClosed)
      throw new Error('Host request is closed to new tool calls.')
    return structuredClone(request)
  }

  /** Releases completed Terminal records after Notice handling and the request's replay protection end. */
  finishTerminalAction(id: string): void {
    const action = this.actions.get(id)
    if (!action?.terminal || (!action.settlement && action.status !== 'expired'))
      return
    if (this.requests.has(action.terminal.snapshot.requestId))
      action.terminal.noticeHandled = true
    else
      this.actions.delete(id)
  }

  /** Only the private execution path records a delivery. A repeated call ID is ambiguous for this request. */
  recordDelivery(receipt: ElectronMcpRendererReceipt, senderWebContentsId: number) {
    const entry = this.requests.get(receipt.requestId)
    if (!entry || entry.record.senderWebContentsId !== senderWebContentsId || entry.record.closed || entry.record.cancelled
      || entry.record.sessionId !== receipt.sessionId || entry.record.turnId !== receipt.turnId) {
      return
    }
    entry.deliveries ??= new Map()
    entry.deliveries.set(receipt.toolCallId, entry.deliveries.has(receipt.toolCallId) ? null : receipt.executionId)
  }

  /** Ends admission. Only the first close can confirm a reply against the Host's own executions. */
  finishRequest(id: string, senderWebContentsId: number, delivery?: ChatDelivery): ChatDelivery | undefined {
    const entry = this.requests.get(id)
    if (!entry || entry.record.senderWebContentsId !== senderWebContentsId)
      throw new Error('Host request source does not match.')
    const confirmed = delivery && !entry.record.closed && !entry.record.cancelled && Date.now() < entry.record.expiresAt
      && delivery.requestId === id && delivery.sessionId === entry.record.sessionId && delivery.turnId === entry.record.turnId
      && delivery.calls.length && delivery.calls.every(call => entry.deliveries?.get(call.callId) === call.executionId)
    delete entry.deliveries
    // Terminal actions keep the source for approval and Notice delivery until expiry.
    if (this.hasTerminalAction(id))
      entry.record.closed = true
    else
      this.requests.delete(id)
    return confirmed ? delivery : undefined
  }

  private hasTerminalAction(requestId: string) {
    for (const action of this.actions.values()) {
      if (action.terminal?.snapshot.requestId === requestId)
        return true
    }
    return false
  }

  /** Invalidates an original request. Existing dispatches keep their real settlement. */
  cancelRequest(id: string, senderWebContentsId: number): number {
    const request = this.requests.get(id)?.record
    if (!request || request.senderWebContentsId !== senderWebContentsId)
      throw new Error('Host request source does not match.')
    const cancelled = this.cancelInvocation({ sessionId: request.sessionId, turnId: request.turnId, senderWebContentsId })
    if (!this.hasTerminalAction(id))
      this.requests.delete(id)
    return cancelled
  }

  /** Cancels a queued notice through the existing request owner, without revoking a committed executor operation. */
  requestSignal(id: string, attribution: InvocationAttribution): AbortSignal {
    this.validateRequest(id, attribution, { allowClosed: true })
    const request = this.requests.get(id)
    if (!request)
      throw new Error(`Unknown Host request '${id}'.`)
    return request.cancel.signal
  }

  /**
   * Registers a new PendingAction for a mutating command.
   */
  createPendingAction(params: {
    attribution: InvocationAttribution
    argv: readonly string[]
    ttlMs?: number
  }): PendingAction {
    const attribution = validateAttribution(params.attribution, params.attribution.senderWebContentsId)
    if (!attribution.turnId || !attribution.toolCallId || typeof attribution.senderWebContentsId !== 'number'
      || !Number.isSafeInteger(attribution.senderWebContentsId) || attribution.senderWebContentsId <= 0) {
      throw new Error(
        'Pending actions require a session, turn, tool call and verified Electron sender.',
      )
    }
    const frozenArgv = Object.freeze([...params.argv])
    const classification = classifyAuvCommand(frozenArgv)

    if (classification.category !== 'mutating') {
      throw new Error(
        `Only mutating commands require a PendingAction; received '${classification.category}'.`,
      )
    }

    const command = classification.command ?? 'unknown'
    const target = extractTarget(frozenArgv)
    const now = Date.now()
    const id = `act_${randomUUID().replace(/-/g, '')}`

    const action: PendingAction = {
      id,
      attribution,
      argv: frozenArgv,
      command,
      target,
      status: 'pending',
      createdAt: now,
      expiresAt: now + (params.ttlMs ?? this.defaultTtlMs),
    }

    this.actions.set(id, action)
    return structuredClone(action)
  }

  /** Binds a prepared local Terminal operation to the original Main request and the actual model call input. */
  createTerminalAction(params: {
    requestId: string
    attribution: InvocationAttribution
    serverName: string
    snapshot: unknown
    arguments: Record<string, unknown>
  }): PendingAction {
    const request = this.validateRequest(params.requestId, params.attribution)
    if (!params.attribution.toolCallId)
      throw new Error('A Terminal action requires the original tool call ID.')
    const snapshot = v.parse(terminalSnapshotSchema, params.snapshot)
    if (snapshot.requestId !== request.id || snapshot.toolCallId !== params.attribution.toolCallId)
      throw new Error('The prepared operation belongs to a different Host request or tool call.')
    const args = params.arguments
    if (Object.keys(args).some(key => !['command', 'cwd', 'timeoutMs'].includes(key))
      || typeof args.command !== 'string' || args.command !== snapshot.command
      || (args.cwd !== undefined && typeof args.cwd !== 'string')
      || (typeof args.cwd === 'string' ? args.cwd.trim() || undefined : undefined) !== snapshot.requestedCwd
      || (args.timeoutMs !== undefined && args.timeoutMs !== snapshot.timeoutMs)) {
      throw new Error('The prepared Terminal operation differs from the original tool arguments.')
    }
    for (const existing of this.actions.values()) {
      if (existing.terminal?.snapshot.requestId === request.id && existing.attribution.toolCallId === params.attribution.toolCallId) {
        if (existing.terminal.serverName !== params.serverName || JSON.stringify(existing.terminal.snapshot) !== JSON.stringify(snapshot))
          throw new Error('The original tool call already identifies another immutable operation.')
        return structuredClone(existing)
      }
    }
    Object.freeze(snapshot.argv)
    Object.freeze(snapshot)
    const now = Date.now()
    const action: PendingAction = {
      id: `act_${randomUUID().replace(/-/g, '')}`,
      attribution: { sessionId: request.sessionId, turnId: request.turnId, toolCallId: params.attribution.toolCallId, senderWebContentsId: request.senderWebContentsId },
      argv: Object.freeze([snapshot.shell, ...snapshot.argv]),
      command: 'terminal_exec',
      status: 'pending',
      createdAt: now,
      expiresAt: Math.min(now + this.defaultTtlMs, request.expiresAt),
      terminal: { serverName: params.serverName, snapshot },
    }
    this.actions.set(action.id, action)
    return structuredClone(action)
  }

  private read(id: string): PendingAction | undefined {
    const action = this.actions.get(id)
    if (!action)
      return undefined

    // Automatic expiration check
    if (action.status === 'pending' || action.status === 'approved') {
      if (Date.now() >= action.expiresAt) {
        action.status = 'expired'
      }
    }

    return action
  }

  /** Returns current approval state without exposing mutable host records. */
  get(id: string): PendingAction | undefined {
    const action = this.read(id)
    return action ? structuredClone(action) : undefined
  }

  /**
   * Approves a pending action.
   */
  approve(id: string): PendingAction {
    const action = this.read(id)
    if (!action) {
      throw new Error(`Pending action '${id}' not found.`)
    }

    if (action.status === 'expired') {
      throw new Error(`Pending action '${id}' has expired.`)
    }

    if (action.status !== 'pending') {
      throw new Error(
        `Pending action '${id}' cannot be approved: current status is '${action.status}'.`,
      )
    }

    action.status = 'approved'
    return structuredClone(action)
  }

  /**
   * Rejects a pending action.
   */
  reject(id: string, reason?: string): PendingAction {
    const action = this.read(id)
    if (!action) {
      throw new Error(`Pending action '${id}' not found.`)
    }

    if (action.status !== 'pending') {
      throw new Error(
        `Pending action '${id}' cannot be rejected: current status is '${action.status}'.`,
      )
    }

    action.status = 'rejected'
    action.settlement = {
      outcome: 'failed',
      executionState: 'not_executed',
      error: reason ?? 'Rejected by human reviewer',
      settledAt: Date.now(),
    }
    return structuredClone(action)
  }

  /**
   * Cancels a pending action (e.g. task aborted or session closed).
   */
  cancel(id: string, reason?: string): PendingAction {
    const action = this.read(id)
    if (!action) {
      throw new Error(`Pending action '${id}' not found.`)
    }

    if (action.status !== 'pending' && action.status !== 'approved')
      throw new Error(`Pending action '${id}' cannot be cancelled: current status is '${action.status}'.`)

    action.status = 'cancelled'
    action.settlement = {
      outcome: 'failed',
      executionState: 'not_executed',
      error: reason ?? 'Cancelled',
      settledAt: Date.now(),
    }
    return structuredClone(action)
  }

  /** Checks approval state, expiry, exact request origin, arguments and executor admission without changing consumption state. */
  private validateAction(
    id: string,
    request: ActionExecution,
  ): PendingAction {
    const action = this.read(id)
    if (!action) {
      throw new Error(`Pending action '${id}' not found.`)
    }

    if (action.status === 'consumed') {
      throw new Error(`Pending action '${id}' has already been consumed (replay rejected).`)
    }

    if (action.status === 'expired') {
      throw new Error(`Pending action '${id}' has expired.`)
    }

    if (action.status === 'pending') {
      throw new Error(`Pending action '${id}' has not been approved.`)
    }

    if (action.status === 'rejected') {
      throw new Error(`Pending action '${id}' was rejected.`)
    }

    if (action.status === 'cancelled') {
      throw new Error(`Pending action '${id}' was cancelled.`)
    }

    if (action.status !== 'approved') {
      throw new Error(`Pending action '${id}' is not in approved state: '${action.status}'.`)
    }
    if (!!action.terminal !== (request.kind === 'terminal'))
      throw new Error('The approval belongs to another execution kind.')

    // 1. Parameter match check
    if (action.argv.length !== request.argv.length || !action.argv.every((val, idx) => val === request.argv[idx])) {
      throw new Error(
        `Pending action '${id}' parameter mismatch: approved arguments do not match requested execution arguments.`,
      )
    }

    // 2. Attribution match check (multi-session cross-contamination guard)
    if (action.attribution.sessionId !== request.attribution.sessionId) {
      throw new Error(
        `Pending action '${id}' attribution mismatch: action was authorized for session '${action.attribution.sessionId}', but requested by session '${request.attribution.sessionId}'.`,
      )
    }

    for (const field of ['turnId', 'toolCallId', 'senderWebContentsId'] as const) {
      if (action.attribution[field] !== request.attribution[field])
        throw new Error(`Pending action '${id}' attribution mismatch: ${field} differs from the approved request.`)
    }

    // 3. Execution preconditions check (conservative target check)
    if (action.terminal)
      this.validateRequest(action.terminal.snapshot.requestId, request.attribution, { allowClosed: true })
    else
      verifyExecutionPreconditions(action.command, action.argv)

    return action
  }

  /** Checks admission before queueing without consuming or reserving the approval. */
  validate(id: string, request: ActionExecution): void {
    this.validateAction(id, request)
  }

  /** Commits Host dispatch after expiry, request and argument checks. It does not confirm native execution. */
  consume(id: string, request: ActionExecution): PendingAction {
    const action = this.validateAction(id, request)
    action.status = 'consumed'
    return structuredClone(action)
  }

  /**
   * Settles an action after execution finishes.
   */
  settle(id: string, outcome: {
    outcome: 'success' | 'failed'
    executionState?: ExecutionState
    exitCode?: number
    error?: string
  }): void {
    const action = this.actions.get(id)
    if (!action || action.status !== 'consumed' || action.settlement)
      throw new Error(`Pending action '${id}' must be consumed and unsettled before settlement.`)
    const executionState: ExecutionState = outcome.executionState
      ?? (outcome.outcome === 'success' ? 'executed' : (outcome.exitCode !== undefined ? 'executed' : 'unknown'))
    action.settlement = {
      ...outcome,
      executionState,
      settledAt: Date.now(),
    }
  }

  /** Cancels waiting actions of this source and turn. Other turns and committed executions retain their state. */
  cancelInvocation(attribution: InvocationAttribution, reason?: string): number {
    const now = Date.now()
    let count = 0
    for (const { record: request, cancel } of this.requests.values()) {
      if (request.sessionId === attribution.sessionId && request.turnId === attribution.turnId
        && request.senderWebContentsId === attribution.senderWebContentsId) {
        request.cancelled = true
        cancel.abort(new Error(reason ?? 'The original Chat request was cancelled.'))
      }
    }
    for (const action of this.actions.values()) {
      if (action.attribution.sessionId === attribution.sessionId
        && action.attribution.turnId === attribution.turnId
        && action.attribution.senderWebContentsId === attribution.senderWebContentsId
        && (action.status === 'pending' || action.status === 'approved')) {
        action.status = 'cancelled'
        action.settlement = {
          outcome: 'failed',
          executionState: 'not_executed',
          error: reason ?? 'Request or session was cancelled',
          settledAt: now,
        }
        count++
      }
    }
    return count
  }

  /** Invalidates waiting approvals when their renderer is destroyed. In-flight work retains its real settlement. */
  cancelBySender(senderWebContentsId: number): void {
    for (const lane of ['terminal', 'computer_use'] as const) {
      for (const sessionId of [...this.grants[lane].get(senderWebContentsId)?.keys() ?? []])
        this.setGrant(lane, sessionId, senderWebContentsId, 'ask')
    }
    for (const { record: request, cancel } of this.requests.values()) {
      if (request.senderWebContentsId === senderWebContentsId) {
        request.cancelled = true
        cancel.abort(new Error('The original Runtime was destroyed.'))
      }
    }
    for (const action of this.actions.values()) {
      if (action.attribution.senderWebContentsId === senderWebContentsId && (action.status === 'pending' || action.status === 'approved'))
        this.cancel(action.id, 'Source renderer closed')
    }
  }

  /**
   * Invalidates and cancels all active actions (e.g. host shutdown).
   */
  invalidateAll(): void {
    const now = Date.now()
    for (const lane of ['terminal', 'computer_use'] as const) {
      for (const [sender, sessions] of [...this.grants[lane]]) {
        for (const sessionId of [...sessions.keys()])
          this.setGrant(lane, sessionId, sender, 'ask')
      }
    }
    for (const { record: request, cancel } of this.requests.values()) {
      request.cancelled = true
      cancel.abort(new Error('The Host stopped.'))
    }
    for (const action of this.actions.values()) {
      if (action.status === 'pending' || action.status === 'approved') {
        action.status = 'cancelled'
        action.settlement = {
          outcome: 'failed',
          executionState: 'not_executed',
          error: 'Host runtime disposed or reset',
          settledAt: now,
        }
      }
    }
  }
}
