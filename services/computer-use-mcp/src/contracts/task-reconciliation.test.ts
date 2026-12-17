import type { SessionTraceEntry } from '../types'
import type { ApplicationReadback } from './task-reconciliation'

import { describe, expect, it } from 'vitest'

import { buildTraceContracts } from './agent-execution'
import { reconcileTaskSteps } from './task-reconciliation'

function attempt(stepId: string, event: SessionTraceEntry['event'] = 'executed', dependsOn: string[] = []) {
  const contracts = buildTraceContracts({
    event,
    toolName: 'computer_act',
    action: { kind: 'click', input: { x: 10, y: 20 } },
    requiresApproval: true,
    backendResult: { performed: true },
  })
  const expected = { objectId: `object-${stepId}`, version: 'v2', check: 'content_digest' }
  return { taskId: 'task', stepId, dependsOn, contracts, expected }
}

function observe(step: ReturnType<typeof attempt>): ApplicationReadback {
  return {
    taskId: step.taskId,
    stepId: step.stepId,
    objectId: step.expected.objectId,
    version: step.expected.version,
    verification: {
      kind: 'business_verification',
      executionLink: 'record_found',
      executionId: step.contracts.execution.executionId,
      check: step.expected.check,
      status: 'verified',
      evidenceRef: 'application-receipt',
    },
  }
}

describe('reconcileTaskSteps', () => {
  it.each([
    ['approval_required', 'pending'],
    ['approved', 'granted'],
    ['rejected', 'denied'],
    ['denied', 'denied'],
  ] as const)('separates %s from dispatch', (event, authorization) => {
    const [projection] = reconcileTaskSteps([attempt('a', event)])
    expect(projection).toMatchObject({ authorization, dispatch: 'not_dispatched', result: 'not_run' })
  })

  it('does not infer a dispatch decision from a missing record', () => {
    const [projection] = reconcileTaskSteps([{ taskId: 'task', stepId: 'a' }])
    expect(projection).toMatchObject({ authorization: 'unknown', dispatch: 'unknown', result: 'unknown' })
  })

  it.each(['dispatching', 'failed'] as const)('keeps %s unknown even when the object exists', (event) => {
    const step = attempt('a', event)
    const readbacks = new Map([[step.contracts.execution, observe(step)]])
    const [projection] = reconcileTaskSteps([step], [], readbacks)
    expect(projection).toMatchObject({ dispatch: 'unknown', result: 'unknown' })
  })

  it('does not treat delivery or a serialized verification as application evidence', () => {
    const step = attempt('a')
    expect(reconcileTaskSteps([step])[0]).toMatchObject({ dispatch: 'delivered', result: 'unknown' })
    const response = { ...step, contracts: { ...step.contracts, businessVerification: observe(step).verification } }
    expect(reconcileTaskSteps([response])[0].result).toBe('unknown')
  })

  it('rejects an execution copy even if the execution ID matches', () => {
    const step = attempt('a')
    const copy = { ...step.contracts.execution }
    expect(reconcileTaskSteps([step], [], new Map([[copy, observe(step)]]))[0].result).toBe('unknown')
  })

  it.each([
    { taskId: 'other-task' },
    { stepId: 'other-step' },
    { objectId: 'other-object' },
    { version: 'v1' },
  ])('rejects a readback for another target: %o', (mismatch) => {
    const step = attempt('a')
    const readbacks = new Map([[step.contracts.execution, { ...observe(step), ...mismatch }]])
    expect(reconcileTaskSteps([step], [], readbacks)[0].result).toBe('unknown')
  })

  it.each([
    { executionLink: 'caller_supplied' },
    { executionLink: 'absent' },
    { executionId: 'another-attempt' },
    { evidenceScope: 'window_state', windowState: 'matched' },
    { check: 'window_title' },
    { evidenceRef: ' ' },
    { status: 'not_run' },
  ] as const)('does not promote incomplete application evidence: %o', (patch) => {
    const step = attempt('a')
    const readback = observe(step)
    const verification = { ...readback.verification, ...patch }
    const readbacks = new Map([[step.contracts.execution, { ...readback, verification }]])
    expect(reconcileTaskSteps([step], [], readbacks)[0].result).toBe('unknown')
  })

  it('keeps a negative readback distinct from an unknown result', () => {
    const step = attempt('a')
    const readback = observe(step)
    readback.verification.status = 'not_verified'
    const readbacks = new Map([[step.contracts.execution, readback]])
    expect(reconcileTaskSteps([step], [], readbacks)[0]).toMatchObject({ dispatch: 'delivered', result: 'not_verified' })
  })

  it.each(['foreground_app', 'window_title', 'screenshot_ready'])('keeps %s separate from business results even without scope metadata', (check) => {
    const step = attempt('a')
    step.expected.check = check
    const readbacks = new Map([[step.contracts.execution, observe(step)]])
    expect(reconcileTaskSteps([step], [], readbacks)[0].result).toBe('unknown')
  })

  it('invalidates only the edited step and its consumers, even out of order', () => {
    const steps = [attempt('share', 'executed', ['export']), attempt('source'), attempt('export', 'executed', ['source']), attempt('other')]
    const readbacks = new Map(steps.map(step => [step.contracts.execution, observe(step)]))
    const projected = reconcileTaskSteps(steps, ['source'], readbacks)
    expect(projected.map(({ stepId, result, freshness }) => [stepId, result, freshness])).toEqual([
      ['share', 'unknown', 'dependency_changed'],
      ['source', 'unknown', 'changed'],
      ['export', 'unknown', 'dependency_changed'],
      ['other', 'verified', 'unchanged'],
    ])
    expect(projected.map(step => step.dispatch)).toEqual(['delivered', 'delivered', 'delivered', 'delivered'])
    expect(reconcileTaskSteps(steps, [], readbacks).every(step => step.result === 'verified')).toBe(true)
  })

  it('keeps missing and cyclic dependencies unresolved without affecting an independent branch', () => {
    const steps = [attempt('a', 'executed', ['b']), attempt('b', 'executed', ['a']), attempt('c', 'executed', ['missing']), attempt('d')]
    const readbacks = new Map(steps.map(step => [step.contracts.execution, observe(step)]))
    const projected = reconcileTaskSteps(steps, [], readbacks)
    expect(projected.map(step => step.freshness)).toEqual(['unknown', 'unknown', 'unknown', 'unchanged'])
    expect(projected.map(step => step.result)).toEqual(['unknown', 'unknown', 'unknown', 'verified'])
  })

  it('withholds results for ambiguous steps, reused attempts or unmapped edits', () => {
    const step = attempt('a')
    const other = attempt('b')
    const readbacks = new Map([[step.contracts.execution, observe(step)]])
    expect(reconcileTaskSteps([step, attempt('a')], [], readbacks)[0].result).toBe('unknown')
    expect(reconcileTaskSteps([step, { ...other, contracts: step.contracts }], [], readbacks)[0].result).toBe('unknown')
    expect(reconcileTaskSteps([step], ['unknown-edit'], readbacks)[0].result).toBe('unknown')
  })
})
