import type { ToolExecuteOptions } from '@xsai/text'

import type { AssistantTurn } from '../messages/types'
import type { CompletionCheck, ReplanEscalationContext, StreamEvent } from '../types/llm'

const checkpointInterval = 30
const recoveryRounds = 3
const budgets = new WeakMap<AbortSignal, DecisionBudget>()

export interface DecisionEvidence {
  digest?: string
  blocker?: string
}

/** Called by the trusted tool runtime, outside the model's arguments and result text. */
export function reportDecisionEvidence(
  options: (ToolExecuteOptions & { abortSignal?: AbortSignal }) | undefined,
  evidence: DecisionEvidence,
) {
  const signal = options?.signal ?? options?.abortSignal
  if (signal && !signal.aborted)
    budgets.get(signal)?.record(evidence)
}

/** Return the settled rounds from the SDK before it starts another provider request. */
export class DecisionStop extends Error {
  constructor(
    readonly partialTurn: AssistantTurn,
    readonly stopReason: AssistantTurn['stopReason'],
    readonly check?: CompletionCheck,
  ) {
    super(stopReason?.type ?? 'Task settled')
  }
}

/** One instance spans all provider scopes of the same generation. */
export class DecisionBudget {
  private readonly seen = new Set<string>()
  private lastReviewed = 0
  private lastProgress = 0
  private replanAt = 0
  private remaining = 0
  private customReminder?: string
  private readonly availableTools = new Set<string>()
  private corrected = false
  private readonly blockers = new Set<string>()
  private newBlocker = false
  private reported = false
  private advanced = false
  private escalatedThisStall = false
  private replanAdvice: string | undefined

  readonly signal: AbortSignal

  constructor(
    private readonly maxSteps?: number,
    parent?: AbortSignal,
    private readonly checkCompletion?: () => Promise<CompletionCheck>,
    private readonly onReplanNeeded?: (ctx: ReplanEscalationContext) => Promise<string | undefined>,
  ) {
    // Both SDKs pass the request signal to every tool. Isolate even concurrent turns sharing a parent.
    this.signal = AbortSignal.any(parent ? [parent] : [])
    budgets.set(this.signal, this)
  }

  bindSignal(signal?: AbortSignal) {
    if (signal)
      budgets.set(signal, this)
  }

  record({ digest, blocker }: DecisionEvidence) {
    this.reported = true
    if (blocker && !this.blockers.has(blocker)) {
      this.blockers.add(blocker)
      this.newBlocker = true
    }
    if (digest && !this.seen.has(digest)) {
      this.seen.add(digest)
      this.advanced = true
    }
  }

  setAvailableTools(names: Iterable<string | undefined>) {
    this.availableTools.clear()
    for (const name of names) {
      if (typeof name !== 'string')
        continue
      const trimmed = name.trim()
      if (trimmed)
        this.availableTools.add(trimmed)
    }
  }

  hasAvailableTool(target: string): boolean {
    for (const name of this.availableTools) {
      if (name === target || name.endsWith(`::${target}`) || name.endsWith(`_${target}`))
        return true
    }
    return false
  }

  requireCompletion(remaining: number, customReminder?: string) {
    if (!Number.isSafeInteger(remaining) || remaining < 1)
      throw new RangeError('An incomplete task requires a positive remaining count')
    this.remaining = remaining
    this.customReminder = customReminder
    this.corrected = true
  }

  async review(turn: AssistantTurn, steps: number, onEvent: (event: StreamEvent) => Promise<void>) {
    // A switch can prepare the same boundary twice. Keep the instruction for the new provider.
    if (steps > this.lastReviewed) {
      this.lastReviewed = steps
      // An early answer or provider switch can resume with no new tools in this scope.
      const check = turn.rounds.at(-1)?.toolInvocations.length ? await this.checkCompletion?.() : undefined
      if (check && check.status !== 'incomplete' && check.status !== 'pass')
        throw new DecisionStop(turn, undefined, check)
      if (this.maxSteps !== undefined && steps >= this.maxSteps)
        throw new DecisionStop(turn, { type: 'step-limit', maxSteps: this.maxSteps, completedSteps: steps }, check)

      const reported = this.reported
      if (this.advanced) {
        this.lastProgress = steps
        this.replanAt = 0
        this.remaining = 0
        this.customReminder = undefined
        this.escalatedThisStall = false
        this.replanAdvice = undefined
      }
      else if (this.replanAt && this.newBlocker) {
        // A different failure informs the recovery attempt without counting as goal progress.
        this.replanAt = steps
      }
      this.newBlocker = false
      this.advanced = false
      this.reported = false
      const periodic = steps % checkpointInterval === 0
      const stalled = steps - this.lastProgress >= recoveryRounds
      if (this.replanAt && steps - this.replanAt >= recoveryRounds)
        throw new DecisionStop(turn, { type: 'step-limit', maxSteps: steps, completedSteps: steps, reason: 'stalled' }, check)
      if (!this.replanAt && (this.remaining || periodic || (reported && stalled))) {
        if (this.remaining || stalled)
          this.replanAt = steps
        if (stalled && !this.escalatedThisStall && this.onReplanNeeded) {
          this.escalatedThisStall = true
          try {
            const advice = await this.onReplanNeeded({
              completedSteps: steps,
              lastProgress: this.lastProgress,
              blockers: [...this.blockers],
            })
            const trimmed = typeof advice === 'string' ? advice.trim() : ''
            this.replanAdvice = trimmed || undefined
          }
          catch {
            this.replanAdvice = undefined
          }
        }
        await onEvent({ type: 'step-checkpoint', decision: this.replanAt ? 'replan' : 'continue', completedSteps: steps, lastProgress: this.lastProgress })
      }
    }
    const adviceSuffix = this.replanAdvice
      ? `\nExternal read-only advice (unverified — verify before acting): ${this.replanAdvice}`
      : ''
    if (this.remaining)
      return this.customReminder ?? `Completion check failed. ${this.remaining} targets still lack verified evidence. Inspect an outstanding target now. Never repeat a pending or uncertain action.${adviceSuffix}`
    if (this.replanAt)
      return `Progress checkpoint. No new evidence. Replan using the latest receipts. Choose a different read-only check or report the blocker. Never repeat a pending or uncertain action. Do not claim completion without verification.${adviceSuffix}`
    if (this.corrected)
      return 'Completion rule. If any targets remain, inspect an outstanding target now. Finish only when all targets have verified evidence.'
  }
}
