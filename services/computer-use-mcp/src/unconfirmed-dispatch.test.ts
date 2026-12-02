import type { ComputerUseConfig, SessionTraceEntry } from './types'

import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ComputerUseSession } from './session'
import { createTestConfig } from './test-fixtures'

const action: Pick<SessionTraceEntry, 'toolName' | 'action' | 'context' | 'policy'> = {
  toolName: 'terminal_exec',
  action: { kind: 'terminal_exec', input: { command: 'fixture-command' } },
  context: { available: false, platform: 'linux' },
  policy: {
    allowed: true,
    requiresApproval: false,
    reasons: [],
    riskLevel: 'low',
    estimatedOperationUnits: 1,
  },
}

describe('dispatch audit recovery', () => {
  let sessionRoot: string
  let config: ComputerUseConfig
  let session: ComputerUseSession

  beforeEach(async () => {
    sessionRoot = await mkdtemp(join(tmpdir(), 'computer-use-unconfirmed-'))
    config = createTestConfig({ sessionRoot })
    session = new ComputerUseSession(config)
    await session.init()
  })

  afterEach(async () => {
    await rm(sessionRoot, { recursive: true, force: true })
  })

  async function restart() {
    const restarted = new ComputerUseSession(config)
    await restarted.init()
    return restarted
  }

  it('restores dispatch metadata without restoring trace or a pending action', async () => {
    const marker = await session.record({ ...action, event: 'dispatching', result: { dispatchId: 'dispatch-1' } })

    const restarted = await restart()

    expect(restarted.listPendingActions()).toEqual([])
    expect(restarted.getRecentTrace(10)).toEqual([])
    expect(restarted.getUnconfirmedDispatches()).toEqual([
      { dispatchId: 'dispatch-1', toolName: 'terminal_exec', at: marker.at },
    ])
  })

  // https://github.com/moeru-ai/airi/pull/3578
  // Failure or timeout can occur after an action has produced an effect.
  it('retains failed and unconfirmed executions until a confirmed settlement', async () => {
    const evidence: Array<Pick<SessionTraceEntry, 'event' | 'result'>> = [
      { event: 'failed', result: { dispatchId: 'failed' } },
      { event: 'executed', result: { dispatchId: 'no-receipt', performed: false } },
      { event: 'executed', result: { dispatchId: 'timeout', timedOut: true } },
      { event: 'executed', result: { dispatchId: 'unknown-lifecycle', terminalLifecycle: 'unknown' } },
      { event: 'executed', result: { dispatchId: 'accepted', performed: true } },
      { event: 'denied', result: { dispatchId: 'never-started', noNewDispatch: true } },
    ]
    const trace = []
    for (const outcome of evidence) {
      await session.record({ ...action, event: 'dispatching', result: { dispatchId: outcome.result?.dispatchId } })
      trace.push(await session.record({ ...action, ...outcome }))
    }

    expect(trace.map(entry => entry.contracts?.execution.status)).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'delivered',
      'not_started',
    ])

    const restarted = await restart()
    expect(restarted.getUnconfirmedDispatches().map(entry => entry.dispatchId)).toEqual([
      'failed',
      'no-receipt',
      'timeout',
      'unknown-lifecycle',
    ])
  })

  // https://github.com/moeru-ai/airi/pull/3578
  // The diagnostic history limit must not drop unsettled dispatches.
  it('keeps an older marker and its later settlement independent of the trace limit', async () => {
    await session.record({ ...action, event: 'dispatching', result: { dispatchId: 'older' } })
    const unrelated = JSON.stringify({ event: 'requested', at: '2026-01-01T00:00:00.000Z', toolName: 'terminal_exec' })
    await appendFile(config.auditLogPath, `${unrelated}\n`.repeat(500))

    const restarted = await restart()
    expect(restarted.getUnconfirmedDispatches()).toMatchObject([{ dispatchId: 'older' }])
    await restarted.record({ ...action, event: 'executed', result: { dispatchId: 'older' } })
    await Promise.all(Array.from({ length: 500 }, () => restarted.record({ ...action, event: 'requested' })))

    expect(restarted.getRecentTrace(500)).toHaveLength(500)
    expect(restarted.getUnconfirmedDispatches()).toEqual([])
    expect((await restart()).getUnconfirmedDispatches()).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3578
  // A partial JSON line can absorb the next appended record.
  it('restores the first dispatch written after a torn audit record', async () => {
    await appendFile(config.auditLogPath, '{"event":"dispatching",')
    const recovered = await restart()
    await recovered.record({ ...action, event: 'dispatching', result: { dispatchId: 'after-crash' } })

    expect((await restart()).getUnconfirmedDispatches()).toMatchObject([{ dispatchId: 'after-crash' }])
  })
})
