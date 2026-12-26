import { buildTraceContracts } from '../contracts/agent-execution'
import { createDrawingExportSession } from '../contracts/drawing-export-session'

function fixtureReceipt() {
  return buildTraceContracts({
    event: 'executed',
    toolName: 'computer_act',
    action: { kind: 'click', input: { x: 10, y: 20 } },
    requiresApproval: true,
    backendResult: { performed: true },
  })
}

/**
 * Drive the private SVG editor with synthetic input receipts. A stage describes
 * the controller's current evidence. It cannot grant approval or publish a file.
 */
export async function createRecoveryDemo() {
  const session = await createDrawingExportSession({ a: fixtureReceipt(), b: fixtureReceipt(), c: fixtureReceipt() })
  let closed = false

  try {
    for (const sheet of ['a', 'b', 'c'] as const) {
      if (!await session.publish(sheet))
        throw new Error('The fixture did not publish all three drawings.')
    }

    await session.verify('a')
    await session.verify('b')
    session.setConnected(false)
    await session.verify('c')
  }
  catch (error) {
    await session.close()
    throw error
  }

  function snapshot() {
    const steps = session.snapshot()
    const { writeAttempts, published, reads, readSuccesses } = session.metrics()
    const third = steps.find(step => step.stepId === 'c')
    let stage = 'waiting'
    if (closed)
      stage = 'ended'
    else if (third?.freshness === 'changed')
      stage = 'edited'
    else if (third?.result === 'verified')
      stage = 'checked'

    return { stage, steps, metrics: { writeAttempts, published, reads, readSuccesses } }
  }

  async function close() {
    if (!closed) {
      await session.close()
      closed = true
    }
  }

  return {
    snapshot,
    close,
    digests: () => ({ ...session.metrics().digests }),
    async advance(action: '/reconnect' | '/edit' | '/close') {
      const { stage } = snapshot()
      if (action === '/reconnect' && stage === 'waiting') {
        session.setConnected(true)
        await session.verify('c')
      }
      else if (action === '/edit' && (stage === 'waiting' || stage === 'checked')) {
        session.edit('c')
      }
      else if (action === '/close' && stage !== 'ended') {
        await close()
      }
      else {
        return undefined
      }

      return snapshot()
    },
  }
}
