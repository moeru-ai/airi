import type { ObservedArtifact, ReadbackSlot } from './task-recovery-readback'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import { buildAgentExecutionContracts, createModelDecision } from './agent-execution'
import { TaskRecoveryController } from './task-recovery-readback'

function makeStep(stepId = 'export', status = 'executed', dependsOn: string[] = []) {
  return {
    taskId: 'report',
    stepId,
    dependsOn,
    contracts: buildAgentExecutionContracts({
      modelDecision: createModelDecision('computer_act', { kind: 'click', input: { x: 5, y: 8 } }),
      result: { content: [], structuredContent: { status, policy: { requiresApproval: false }, backendResult: { performed: true } } },
    }),
    expected: {
      objectId: `document-${stepId}`,
      version: 'v2',
      check: 'content_digest',
      sha256: createHash('sha256').update('report').digest('hex'),
    },
  }
}

function artifact(slot: ReadbackSlot): ObservedArtifact {
  return { ...slot, slot, bytes: Buffer.from('[report]').subarray(1, 7) }
}

describe('task recovery controller', () => {
  it('hashes the stored byte range and returns only the step projection', async () => {
    const observe = vi.fn<(slot: ReadbackSlot) => Promise<ObservedArtifact>>()
    const task = new TaskRecoveryController([makeStep()], observe)
    const slot = task.slotFor('export')!
    expect(Object.isFrozen(slot)).toBe(true)
    expect(observe).not.toHaveBeenCalled()
    observe.mockResolvedValueOnce(artifact(slot))
    const snapshot = await task.verify('export')
    expect(observe).toHaveBeenCalledExactlyOnceWith(slot)
    expect(snapshot).toEqual([{
      stepId: 'export',
      authorization: 'not_required',
      dispatch: 'delivered',
      result: 'verified',
      freshness: 'unchanged',
    }])
    snapshot[0].result = 'not_verified'
    expect(task.snapshot()[0].result).toBe('verified')
  })

  it.each(['denied', 'approval_required', 'failed'])('does not read a slot for %s', async (status) => {
    const observe = vi.fn()
    const task = new TaskRecoveryController([makeStep('export', status)], observe)
    expect(task.slotFor('export')).toBeUndefined()
    await task.verify('export')
    expect(observe).not.toHaveBeenCalled()
  })

  it('rejects replay markers, unbound checks, invalid digests, and contradictory authorization', async () => {
    const steps = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => makeStep(id))
    steps[0].contracts.execution.doNotReplay = true
    steps[1].contracts.execution.dispatch = 'unknown'
    steps[2].expected.check = 'window_title'
    steps[3].expected.sha256 = 'not-a-digest'
    steps[4].contracts.authorization.source = 'host'
    steps[5].contracts.businessVerification.executionId = 'other-execution'
    const observe = vi.fn()
    const task = new TaskRecoveryController(steps, observe)
    for (const step of steps)
      await task.verify(step.stepId)
    await task.verify('unbound')
    expect(observe).not.toHaveBeenCalled()
    expect(task.snapshot().every(step => step.result === 'unknown')).toBe(true)
  })

  it.each(['taskId', 'stepId', 'executionId', 'objectId', 'version'] as const)('rejects a mismatched %s despite identical bytes', async (field) => {
    const observe = vi.fn()
    const task = new TaskRecoveryController([makeStep()], observe)
    const stored = artifact(task.slotFor('export')!)
    observe.mockResolvedValueOnce({ ...stored, [field]: 'other' })
    expect((await task.verify('export'))[0].result).toBe('unknown')
  })

  it('does not reuse the last proof for missing, empty or unreadable observations', async () => {
    const observe = vi.fn()
    const task = new TaskRecoveryController([makeStep()], observe)
    const stored = artifact(task.slotFor('export')!)
    observe
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ ...stored, bytes: new Uint8Array() })
      .mockRejectedValueOnce(new Error('Unavailable'))
    expect((await task.verify('export'))[0].result).toBe('verified')
    expect((await task.verify('export'))[0].result).toBe('unknown')
    expect((await task.verify('export'))[0].result).toBe('unknown')
    expect((await task.verify('export'))[0].result).toBe('unknown')
  })

  it('does not transfer the same execution or a copied slot to another session', async () => {
    const step = makeStep()
    const observe = vi.fn()
    const old = new TaskRecoveryController([step], observe)
    const record = artifact(old.slotFor('export')!)
    old.close()
    const next = new TaskRecoveryController([step], observe)
    const current = next.slotFor('export')!
    expect(current).not.toBe(record.slot)
    observe.mockResolvedValueOnce(record).mockResolvedValueOnce({ ...record, slot: { ...current } })
    expect((await next.verify('export'))[0].result).toBe('unknown')
    expect((await next.verify('export'))[0].result).toBe('unknown')
  })

  it('cannot revive a descendant when the owner sends an empty edit list', async () => {
    const steps = [makeStep('source'), makeStep('table', 'executed', ['source']), makeStep('export', 'executed', ['table']), makeStep('other')]
    const observe = vi.fn()
    const task = new TaskRecoveryController(steps, observe)
    for (const id of ['export', 'other']) {
      observe.mockResolvedValueOnce(artifact(task.slotFor(id)!))
      await task.verify(id)
    }
    task.invalidate(['source'])
    task.invalidate([])
    expect(task.slotFor('export')).toBeUndefined()
    expect(await task.verify('export')).toMatchObject([
      { freshness: 'changed' },
      { freshness: 'dependency_changed' },
      { freshness: 'dependency_changed', result: 'unknown' },
      { freshness: 'unchanged', result: 'verified' },
    ])
    expect(observe).toHaveBeenCalledTimes(2)
  })

  it.each([
    { status: 'not_verified' },
    { status: 'verified' },
    { status: 'unknown' },
    { evidenceScope: 'window_state' },
    { windowState: 'matched' },
    { evidenceRef: 'receipt' },
    { executionLink: 'caller_supplied' },
    { check: 'foreground_app' },
    { observed: 'foreground' },
  ] as const)('does not issue a slot over prior evidence: %o', async (prior) => {
    const step = makeStep()
    step.contracts.businessVerification = { ...step.contracts.businessVerification, ...prior }
    const observe = vi.fn()
    const task = new TaskRecoveryController([step], observe)
    expect(task.slotFor('export')).toBeUndefined()
    expect((await task.verify('export'))[0].result).toBe('unknown')
    expect(observe).not.toHaveBeenCalled()
  })

  it.each(['execution', 'authorization', 'verification', 'scope', 'version', 'task', 'close'] as const)('retires a pending read after a change to %s', async (change) => {
    const deferred = Promise.withResolvers<ObservedArtifact>()
    const step = makeStep()
    const task = new TaskRecoveryController([step], () => deferred.promise)
    const stored = artifact(task.slotFor('export')!)
    const pending = task.verify('export')
    if (change === 'execution')
      step.contracts.execution = { ...step.contracts.execution }
    if (change === 'authorization')
      step.contracts.authorization.status = 'denied'
    if (change === 'verification')
      step.contracts.businessVerification.status = 'not_verified'
    if (change === 'scope')
      step.contracts.businessVerification.evidenceScope = 'window_state'
    if (change === 'version')
      step.expected.version = 'v3'
    if (change === 'task')
      step.taskId = 'other'
    if (change === 'close')
      task.close()
    deferred.resolve(stored)
    expect((await pending)[0].result).toBe('unknown')
    expect(task.slotFor('export')).toBeUndefined()
  })

  it.each([
    { status: 'not_verified' },
    { executionId: 'other' },
    { evidenceScope: 'window_state' },
    { windowState: 'not_matched' },
  ] as const)('retires the verified result and its consumers after conflicting evidence: %o', async (patch) => {
    const source = makeStep('source')
    const steps = [source, makeStep('export', 'executed', ['source'])]
    const observe = vi.fn()
    const task = new TaskRecoveryController(steps, observe)
    for (const step of steps) {
      observe.mockResolvedValueOnce(artifact(task.slotFor(step.stepId)!))
      await task.verify(step.stepId)
    }
    expect(task.snapshot().map(step => step.result)).toEqual(['verified', 'verified'])
    const original = source.contracts.businessVerification
    source.contracts.businessVerification = { ...original, ...patch }
    expect(task.snapshot()).toMatchObject([
      { freshness: 'changed', result: 'unknown' },
      { freshness: 'dependency_changed', result: 'unknown' },
    ])
    source.contracts.businessVerification = original
    expect((await task.verify('source'))[0].result).toBe('unknown')
    expect((await task.verify('export'))[1].result).toBe('unknown')
    expect(observe).toHaveBeenCalledTimes(2)
  })

  it('ignores a delayed success after a newer query fails', async () => {
    const deferred = Promise.withResolvers<ObservedArtifact>()
    const observe = vi.fn().mockReturnValueOnce(deferred.promise).mockRejectedValueOnce(new Error('Offline'))
    const task = new TaskRecoveryController([makeStep()], observe)
    const stored = artifact(task.slotFor('export')!)
    const first = task.verify('export')
    expect((await task.verify('export'))[0].result).toBe('unknown')
    deferred.resolve(stored)
    expect((await first)[0].result).toBe('unknown')
    expect(task.snapshot()[0].result).toBe('unknown')
  })

  it('does not issue a dependent slot if the source was already disputed at construction', async () => {
    const source = makeStep('source')
    source.contracts.businessVerification.status = 'not_verified'
    const observe = vi.fn()
    const task = new TaskRecoveryController([source, makeStep('export', 'executed', ['source'])], observe)
    source.contracts.businessVerification.status = 'not_run'
    expect(task.slotFor('export')).toBeUndefined()
    expect((await task.verify('export'))[1].result).toBe('unknown')
    expect(observe).not.toHaveBeenCalled()
  })

  it('cannot reuse an application result after revocation and restoration of authorization', async () => {
    const step = makeStep()
    const observe = vi.fn()
    const task = new TaskRecoveryController([step], observe)
    observe.mockResolvedValue(artifact(task.slotFor('export')!))
    expect((await task.verify('export'))[0].result).toBe('verified')
    step.contracts.authorization.status = 'denied'
    expect(task.snapshot()[0].result).toBe('unknown')
    step.contracts.authorization.status = 'not_required'
    expect((await task.verify('export'))[0].result).toBe('unknown')
    expect(observe).toHaveBeenCalledOnce()
  })
})
