import type { AgentExecutionContracts, ExecutionContract } from './agent-execution'
import type { StepProjection, TaskStepEvidence } from './task-reconciliation'

import { createHash } from 'node:crypto'

import { reconcileTaskSteps } from './task-reconciliation'

/** The task owner fixes the source revision and expected digest before observation. */
export interface ReadbackStep extends TaskStepEvidence {
  expected?: NonNullable<TaskStepEvidence['expected']> & { sha256: string }
}

/** The application keeps this exact handle with the artifact. Copies do not identify the same attempt. */
export interface ReadbackSlot {
  readonly taskId: string
  readonly stepId: string
  readonly executionId: string
  readonly objectId: string
  readonly version: string
}

/** The observer reads these fields from the stored record, independently of the query. */
export interface ObservedArtifact extends ReadbackSlot {
  readonly slot: ReadbackSlot
  readonly bytes: Uint8Array
}

interface FixedStep extends ReadbackStep {
  dependsOn: readonly string[]
  originalExecution?: ExecutionContract
}

interface Binding {
  slot: ReadbackSlot
  sha256: string
  generation: number
  result: 'unknown' | 'verified' | 'not_verified'
}

type Observer = (slot: ReadbackSlot) => Promise<ObservedArtifact | undefined>

function hasUnobservedResult({ authorization, execution, modelDecision, businessVerification: evidence }: AgentExecutionContracts) {
  // Trace builders can omit executionId on not_run. Any existing observation needs its own reconciliation.
  return modelDecision.kind === 'model_decision' && Boolean(modelDecision.decisionId.trim())
    && authorization.kind === 'authorization' && execution.kind === 'execution'
    && evidence.kind === 'business_verification' && evidence.status === 'not_run'
    && (evidence.executionId === undefined || evidence.executionId === execution.executionId)
    && evidence.executionLink === undefined && evidence.evidenceScope === undefined
    && evidence.windowState === undefined && evidence.check === undefined
    && evidence.expected === undefined && evidence.observed === undefined
    && evidence.evidenceRef === undefined && evidence.proves === undefined && evidence.doesNotProve === undefined
}

function capture(step: ReadbackStep): FixedStep {
  const { contracts, expected } = step
  return {
    taskId: step.taskId,
    stepId: step.stepId,
    dependsOn: [...(step.dependsOn ?? [])],
    expected: expected && { ...expected },
    originalExecution: contracts?.execution,
    contracts: contracts && {
      ...contracts,
      modelDecision: { ...contracts.modelDecision },
      authorization: { ...contracts.authorization },
      execution: { ...contracts.execution },
      businessVerification: { ...contracts.businessVerification },
    },
  }
}

function matches(step: FixedStep, current: ReadbackStep) {
  const previous = step.contracts
  const live = current.contracts
  return current.taskId === step.taskId && current.stepId === step.stepId
    && current.expected?.objectId === step.expected?.objectId
    && current.expected?.version === step.expected?.version
    && current.expected?.check === step.expected?.check
    && current.expected?.sha256 === step.expected?.sha256
    && (current.dependsOn?.length ?? 0) === step.dependsOn.length
    && step.dependsOn.every((id, index) => id === current.dependsOn?.[index])
    && (!live || hasUnobservedResult(live))
    && live?.modelDecision.decisionId === previous?.modelDecision.decisionId
    && live?.execution === step.originalExecution
    && live?.execution.executionId === previous?.execution.executionId
    && live?.execution.status === previous?.execution.status
    && live?.execution.dispatch === previous?.execution.dispatch
    && live?.execution.doNotReplay === previous?.execution.doNotReplay
    && live?.authorization.source === previous?.authorization.source
    && live?.authorization.status === previous?.authorization.status
    && live?.authorization.authorizationId === previous?.authorization.authorizationId
    && live?.authorization.pendingActionId === previous?.authorization.pendingActionId
    && live?.businessVerification.executionId === previous?.businessVerification.executionId
}

function compare(binding: Binding, record?: ObservedArtifact): Binding['result'] {
  const { slot } = binding
  if (!record || record.slot !== slot || record.taskId !== slot.taskId || record.stepId !== slot.stepId
    || record.executionId !== slot.executionId || record.objectId !== slot.objectId || record.version !== slot.version) {
    return 'unknown'
  }
  const { bytes } = record
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || !(bytes.buffer instanceof ArrayBuffer))
    return 'unknown'

  // Copy the exact view, including a Buffer slice, before hashing.
  const digest = createHash('sha256').update(new Uint8Array(bytes)).digest('hex')
  return digest === binding.sha256 ? 'verified' : 'not_verified'
}

/**
 * One service session owns this fixed task. The observer reads only application-owned slots.
 * Close the controller before replacing the task or its attempts. Neither snapshots nor slots authorize execution.
 */
export class TaskRecoveryController {
  readonly #current: readonly ReadbackStep[]
  readonly #observe: Observer
  readonly #steps: FixedStep[]
  readonly #bindings = new Map<string, Binding>()
  readonly #changed = new Set<string>()
  #closed = false

  constructor(current: readonly ReadbackStep[], observe: Observer) {
    this.#current = current
    this.#observe = observe
    this.#steps = current.map(capture)
    // An owner cannot clear a pre-existing conflict by editing the source after construction.
    for (const step of this.#steps) {
      if (step.contracts && !hasUnobservedResult(step.contracts))
        this.#changed.add(step.stepId)
    }
    const initial = reconcileTaskSteps(this.#steps, [...this.#changed])
    for (const [index, step] of this.#steps.entries()) {
      const { taskId, stepId, contracts, expected } = step
      const { dispatch, freshness } = initial[index]
      if (!contracts || dispatch !== 'delivered' || freshness !== 'unchanged')
        continue
      if (expected?.check !== 'content_digest' || !expected.objectId.trim() || !expected.version.trim() || !/^[a-f0-9]{64}$/.test(expected.sha256))
        continue

      const { authorization, execution } = contracts
      if (authorization.source !== (authorization.status === 'granted' ? 'host' : 'policy'))
        continue
      const slot = Object.freeze({ taskId, stepId, executionId: execution.executionId, objectId: expected.objectId, version: expected.version })
      this.#bindings.set(stepId, { slot, sha256: expected.sha256, generation: 0, result: 'unknown' })
    }
  }

  /** Give the internal producer a handle to retain with the original bytes. */
  slotFor(stepId: string): ReadbackSlot | undefined {
    this.snapshot()
    return this.#bindings.get(stepId)?.slot
  }

  snapshot(): StepProjection[] {
    if (this.#current.length !== this.#steps.length || this.#steps.some((step, i) => this.#current[i]?.taskId !== step.taskId))
      this.close()
    if (this.#closed) {
      return this.#steps.map(({ stepId }) => ({
        stepId,
        authorization: 'unknown',
        dispatch: 'unknown',
        result: 'unknown',
        freshness: 'unknown',
      }))
    }

    for (const [index, step] of this.#steps.entries()) {
      if (!matches(step, this.#current[index]))
        this.#changed.add(step.stepId)
    }

    const projection = reconcileTaskSteps(this.#steps, [...this.#changed])
    for (const step of projection) {
      if (step.freshness !== 'unchanged')
        this.#bindings.delete(step.stepId)
      const binding = this.#bindings.get(step.stepId)
      if (binding)
        step.result = binding.result
    }
    return projection
  }

  /** A newer query supersedes an older one, including when the newer read fails. */
  async verify(stepId: string): Promise<StepProjection[]> {
    const before = this.snapshot()
    const binding = this.#bindings.get(stepId)
    if (!binding)
      return before

    const generation = ++binding.generation
    binding.result = 'unknown'
    try {
      const record = await this.#observe(binding.slot)
      const current = this.snapshot()
      if (this.#bindings.get(stepId) !== binding || binding.generation !== generation)
        return current
      binding.result = compare(binding, record)
    }
    catch {
      // No application evidence. Keep the result unknown without dispatching a fallback.
      return this.snapshot()
    }
    return this.snapshot()
  }

  /** Edits retire the affected slots and their dependents for the rest of this session. */
  invalidate(changedStepIds: readonly string[]) {
    for (const id of changedStepIds)
      this.#changed.add(id)
    this.snapshot()
  }

  close() {
    this.#closed = true
    this.#bindings.clear()
  }
}
