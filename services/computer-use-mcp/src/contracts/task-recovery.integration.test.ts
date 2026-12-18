import type { ObservedArtifact } from './task-recovery-readback'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { buildTraceContracts } from './agent-execution'
import { TaskRecoveryController } from './task-recovery-readback'

const sheets = ['a', 'b', 'c'] as const

type Sheet = typeof sheets[number]

class DrawingEditor {
  private readonly files = new Map<string, ObservedArtifact>()
  private readonly published = new Set<string>()
  private readonly revisions = { a: 'r2', b: 'r2', c: 'r2' }
  readonly events: string[] = []
  connected = true
  afterRead?: () => Promise<void>

  approveBatch() {
    this.events.push('approve')
    const steps = sheets.map(stepId => ({
      taskId: 'drawing-set',
      stepId,
      contracts: buildTraceContracts({
        event: 'executed',
        toolName: 'computer_act',
        action: { kind: 'click', input: { x: 10, y: 20 } },
        requiresApproval: true,
        backendResult: { performed: true },
      }),
      expected: {
        objectId: `drawing-${stepId}`,
        version: this.revisions[stepId],
        check: 'content_digest',
        sha256: createHash('sha256').update(`sheet:${stepId}`).digest('hex'),
      },
    }))

    return new TaskRecoveryController(steps, async (slot) => {
      this.events.push(`read:${slot.stepId}`)
      if (!this.connected)
        throw new Error('Editor disconnected')

      // Return the record from the write, never a receipt built from the read request.
      const saved = this.files.get(slot.objectId)
      await this.afterRead?.()
      return saved
    })
  }

  publish(task: TaskRecoveryController, sheet: Sheet, version = this.revisions[sheet], content = `sheet:${sheet}`) {
    const slot = task.slotFor(sheet)
    if (!slot)
      throw new Error('No delivery for this sheet')

    if (this.published.has(slot.executionId))
      throw new Error('The editor already wrote this export')

    this.published.add(slot.executionId)
    this.events.push(`write:${sheet}`)
    const objectId = `drawing-${sheet}`
    this.files.set(objectId, { ...slot, slot, objectId, version, bytes: Buffer.from(content) })
  }

  edit(task: TaskRecoveryController, sheet: Sheet) {
    this.revisions[sheet] = 'r3'
    task.invalidate([sheet])
  }
}

describe('in-memory drawing editor recovery', () => {
  it('recovers the third export after reconnect with one read and no new approval or write', async () => {
    const app = new DrawingEditor()
    const task = app.approveBatch()
    for (const sheet of sheets)
      app.publish(task, sheet)

    await task.verify('a')
    await task.verify('b')
    app.connected = false
    expect(await task.verify('c')).toMatchObject([
      { stepId: 'a', result: 'verified' },
      { stepId: 'b', result: 'verified' },
      { stepId: 'c', dispatch: 'delivered', result: 'unknown' },
    ])

    app.connected = true
    await task.verify('c')
    expect(task.snapshot().map(step => step.result)).toEqual(['verified', 'verified', 'verified'])
    expect(app.events).toEqual(['approve', 'write:a', 'write:b', 'write:c', 'read:a', 'read:b', 'read:c', 'read:c'])
  })

  it('rejects a previous export with the same name, revision and bytes', async () => {
    const app = new DrawingEditor()
    const previous = app.approveBatch()
    app.publish(previous, 'c')
    previous.close()

    const task = app.approveBatch()
    expect((await task.verify('c'))[2].result).toBe('unknown')
    app.publish(task, 'c')
    expect((await task.verify('c'))[2].result).toBe('verified')
  })

  it('distinguishes the wrong revision from wrong bytes on the current revision', async () => {
    const app = new DrawingEditor()
    const task = app.approveBatch()
    app.publish(task, 'b', 'r1')
    app.publish(task, 'c', 'r2', 'sheet:x')
    expect((await task.verify('b'))[1].result).toBe('unknown')
    expect((await task.verify('c'))[2].result).toBe('not_verified')
  })

  it('discards an in-flight read if the user edits the drawing before it returns', async () => {
    const app = new DrawingEditor()
    const task = app.approveBatch()
    app.publish(task, 'c')
    const captured = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    app.afterRead = () => {
      captured.resolve()
      return release.promise
    }

    const pending = task.verify('c')
    await captured.promise
    app.edit(task, 'c')
    release.resolve()
    expect((await pending)[2]).toMatchObject({ freshness: 'changed', dispatch: 'delivered', result: 'unknown' })
    expect((await task.verify('c'))[2].result).toBe('unknown')
    expect(app.events).toEqual(['approve', 'write:c', 'read:c'])
  })
})
