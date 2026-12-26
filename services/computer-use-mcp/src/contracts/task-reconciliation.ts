import type { ActiveTask, TaskStep } from '../state'
import type { AgentExecutionContracts, AuthorizationContract, BusinessVerificationContract, ExecutionContract } from './agent-execution'

import { projectAttempt } from './trace-evidence'

/** One step and its current attempt from a single task snapshot. */
export interface TaskStepEvidence extends Pick<TaskStep, 'stepId'> {
  taskId: ActiveTask['id']
  dependsOn?: readonly string[]
  contracts?: AgentExecutionContracts
  expected?: { objectId: string, version: string, check: string }
}

/** Only an application observer inside the service can supply a readback. */
export interface ApplicationReadback {
  taskId: string
  stepId: string
  objectId: string
  version: string
  verification: BusinessVerificationContract
}

/** A change invalidates the result, but preserves the dispatch history. */
export interface StepProjection {
  stepId: string
  authorization: AuthorizationContract['status'] | 'unknown'
  dispatch: 'not_dispatched' | 'delivered' | 'unknown'
  result: BusinessVerificationContract['status']
  freshness: 'unchanged' | 'changed' | 'dependency_changed' | 'unknown'
}

function projectFreshness(steps: readonly TaskStepEvidence[], changedIds: readonly string[]) {
  const freshness = new Map<string, StepProjection['freshness']>()
  const dependents = new Map<string, string[]>()
  const pending = new Map<string, number>()
  const executions = new Set<string>()
  const ready: string[] = []
  for (const { taskId, stepId, dependsOn = [], contracts } of steps) {
    if (!taskId.trim() || taskId !== steps[0].taskId || !stepId.trim() || pending.has(stepId))
      return freshness
    if (contracts) {
      const id = contracts.execution.executionId
      if (!id.trim() || executions.has(id))
        return freshness
      executions.add(id)
    }

    pending.set(stepId, dependsOn.length)
    if (!dependsOn.length)
      ready.push(stepId)
    for (const parent of dependsOn) {
      const children = dependents.get(parent) ?? []
      children.push(stepId)
      dependents.set(parent, children)
    }
  }

  const changed = new Set(changedIds)
  if (changedIds.some(id => !pending.has(id)))
    return freshness

  // Process parents first. Cycles and missing dependencies leave their branches unresolved.
  const affected = new Set<string>()
  for (const id of ready) {
    const state = changed.has(id) ? 'changed' : affected.has(id) ? 'dependency_changed' : 'unchanged'
    freshness.set(id, state)
    for (const child of dependents.get(id) ?? []) {
      if (state !== 'unchanged')
        affected.add(child)
      const remaining = pending.get(child)! - 1
      pending.set(child, remaining)
      if (remaining === 0)
        ready.push(child)
    }
  }
  return freshness
}

function projectResult(step: TaskStepEvidence, readback?: ApplicationReadback): StepProjection['result'] {
  const { expected, contracts } = step
  if (!readback || !contracts || !expected)
    return 'unknown'

  if (readback.taskId !== step.taskId || readback.stepId !== step.stepId
    || !expected.objectId.trim() || expected.objectId !== readback.objectId
    || !expected.version.trim() || expected.version !== readback.version) {
    return 'unknown'
  }

  const { verification } = readback
  if (verification.kind !== 'business_verification' || verification.executionLink !== 'record_found'
    || verification.executionId !== contracts.execution.executionId
    || verification.evidenceScope !== undefined || verification.windowState !== undefined
    || !expected.check.trim() || expected.check !== verification.check || !verification.evidenceRef?.trim()) {
    return 'unknown'
  }

  // The desktop checks establish window facts, even when an adapter omits the scope.
  if (['foreground_app', 'window_title', 'screenshot_ready'].includes(verification.check))
    return 'unknown'

  const prior = contracts.businessVerification
  if (prior.executionId !== undefined && prior.executionId !== contracts.execution.executionId)
    return 'unknown'
  if ((prior.status === 'verified' || prior.status === 'not_verified') && prior.status !== verification.status)
    return 'unknown'

  return verification.status === 'verified' || verification.status === 'not_verified' ? verification.status : 'unknown'
}

/**
 * Project one snapshot without scheduling actions or granting replay.
 * Keep all edits since the observation in changedStepIds. Discard affected readbacks before clearing those edits.
 * The optional readbacks use the original in-process execution objects as keys.
 * Never populate this index from tool arguments or serialized results.
 */
export function reconcileTaskSteps(
  steps: readonly TaskStepEvidence[],
  changedStepIds: readonly string[] = [],
  readbacks?: ReadonlyMap<ExecutionContract, ApplicationReadback>,
): StepProjection[] {
  const freshness = projectFreshness(steps, changedStepIds)
  return steps.map((step): StepProjection => {
    const { stepId, contracts } = step
    const current = freshness.get(stepId) ?? 'unknown'
    const attempt = projectAttempt(contracts)
    const result = contracts && current === 'unchanged' && attempt.dispatch === 'delivered'
      ? projectResult(step, readbacks?.get(contracts.execution))
      : attempt.result
    return { stepId, ...attempt, freshness: current, result }
  })
}
