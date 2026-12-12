import type { ApprovalRequest } from './approval'

import { createContext as createBroadcastChannelContext } from '@moeru/eventa/adapters/broadcast-channel'
import { afterEach, describe, expect, it } from 'vitest'

import { approvalAskEvent, approvalDecideEvent, approvalForgetEvent, approvalSettled, approvalStateEvent, approvalStates, decideApproval, forgetApproval, holdApproval, requestApproval, requestLocalApproval, settleApproval } from './approval'

function request(kind = 'test-kind'): ApprovalRequest {
  return { kind, labels: { titleKey: 'test.title', approveKey: 'test.approve', rejectKey: 'test.reject' }, units: [{ rows: [{ text: 'A change' }] }] }
}

/** Messages between windows arrive on a later task. */
const delivered = () => new Promise(resolve => setTimeout(resolve, 30))

/** Another window on the same channel. It records the states and the forgets that it hears. */
function otherWindow() {
  const channel = new BroadcastChannel('airi:approvals')
  const { context, dispose } = createBroadcastChannelContext(channel)
  const received: Array<{ event: 'state' | 'forget', body: unknown }> = []
  context.on(approvalStateEvent, ({ body }) => received.push({ event: 'state', body }))
  context.on(approvalForgetEvent, ({ body }) => received.push({ event: 'forget', body }))
  return {
    context,
    received,
    close: () => {
      dispose()
      channel.close()
    },
  }
}

let calls = 0
const nextId = () => `call-${++calls}`

afterEach(() => {
  approvalStates.clear()
})

describe('approval requests', () => {
  it('puts calls that wait at the same time in one batch, and starts a new batch after a decision', async () => {
    const [first, second] = [nextId(), nextId()]
    const waitingFirst = requestApproval(first, request())
    const waitingSecond = requestApproval(second, request())
    expect(approvalStates.get(first)).toMatchObject({ status: 'waiting', batch: first })
    expect(approvalStates.get(second)).toMatchObject({ status: 'waiting', batch: first })

    decideApproval(first, { approved: true })
    decideApproval(second, { approved: false })
    expect(await waitingFirst).toEqual({ approved: true })
    expect(await waitingSecond).toEqual({ approved: false })

    // A call of a later step starts its own batch, so it gets its own card.
    const third = nextId()
    const waitingThird = requestApproval(third, request())
    expect(approvalStates.get(third)).toMatchObject({ status: 'waiting', batch: third })
    decideApproval(third, { approved: true })
    await waitingThird
  })

  it('records the request, the decision, and the batch in the result', async () => {
    const id = nextId()
    const waiting = requestApproval(id, request())
    decideApproval(id, { approved: true, items: [0] })
    const decision = await waiting
    expect(JSON.parse(approvalSettled(id, decision, 'Done.'))).toEqual({
      status: 'approved',
      note: 'The owner approved. Done.',
      decision: { approved: true, items: [0] },
      request: request(),
      batch: id,
    })
  })

  it('settles without a decision when the run stops, and changes nothing', async () => {
    const id = nextId()
    const stop = new AbortController()
    const waiting = requestApproval(id, request(), stop.signal)
    stop.abort()
    expect(await waiting).toBeUndefined()
    expect(approvalStates.get(id)).toMatchObject({ status: 'settled', decision: undefined })
    expect(JSON.parse(approvalSettled(id, undefined, 'Done.'))).toMatchObject({ status: 'stopped', batch: id })
  })

  it('tells other windows the state, and answers only for its own calls', async () => {
    const other = otherWindow()
    try {
      const id = nextId()
      const waiting = requestApproval(id, request())
      await delivered()
      expect(other.received).toContainEqual({ event: 'state', body: { id, state: expect.objectContaining({ status: 'waiting', batch: id }) } })

      other.received.length = 0
      void other.context.emit(approvalAskEvent, { id })
      void other.context.emit(approvalAskEvent, { id: 'call-of-another-window' })
      await delivered()
      expect(other.received).toEqual([{ event: 'state', body: { id, state: expect.objectContaining({ status: 'waiting' }) } }])

      // A decision from another window reaches the call that waits here.
      void other.context.emit(approvalDecideEvent, { id, decision: { approved: false } })
      expect(await waiting).toEqual({ approved: false })
    }
    finally {
      other.close()
    }
  })

  it('drops a state once the result arrived, except where a card still shows the call from its state', async () => {
    const other = otherWindow()
    try {
      const id = nextId()
      const waiting = requestApproval(id, request())
      decideApproval(id, { approved: true })
      await waiting

      // A card here still waits for the result, so the forget of another window keeps the state.
      holdApproval(id, true)
      void other.context.emit(approvalForgetEvent, { id })
      await delivered()
      expect(approvalStates.has(id)).toBe(true)

      // The result arrived here too, so the card drops it.
      forgetApproval(id)
      expect(approvalStates.has(id)).toBe(false)
      other.received.length = 0
      await delivered()
      expect(other.received).toContainEqual({ event: 'forget', body: { id } })

      // Without a card that holds it, the forget of another window drops the state.
      const next = nextId()
      const waitingNext = requestApproval(next, request())
      decideApproval(next, { approved: true })
      await waitingNext
      void other.context.emit(approvalForgetEvent, { id: next })
      await delivered()
      expect(approvalStates.has(next)).toBe(false)
    }
    finally {
      other.close()
    }
  })

  it('keeps a local call in its window, so a page on the channel cannot read, replace, or decide it', async () => {
    const other = otherWindow()
    try {
      const id = nextId()
      const waiting = requestLocalApproval(id, request('host-terminal'))
      await delivered()
      expect(other.received).toEqual([])

      void other.context.emit(approvalAskEvent, { id })
      await delivered()
      expect(other.received).toEqual([])

      // A forged state and a forged decision from the channel change nothing here.
      void other.context.emit(approvalStateEvent, { id, state: { status: 'waiting', request: request('forged'), batch: id } })
      void other.context.emit(approvalDecideEvent, { id, decision: { approved: true } })
      void other.context.emit(approvalForgetEvent, { id })
      await delivered()
      expect(approvalStates.get(id)).toEqual({ status: 'waiting', request: request('host-terminal'), batch: id })

      // Only the card of this window decides, and the decision stays here. The other page also hears its own forged
      // events, so the check starts after them.
      other.received.length = 0
      decideApproval(id, { approved: false })
      expect(await waiting).toEqual({ approved: false })
      await delivered()
      expect(other.received).toEqual([])
    }
    finally {
      other.close()
    }
  })

  it('settles a local call only here, and keeps it out of the batch of the model calls', async () => {
    const other = otherWindow()
    try {
      const modelCall = nextId()
      const waitingModel = requestApproval(modelCall, request())
      const local = nextId()
      const waitingLocal = requestLocalApproval(local, request('host-terminal'))
      const laterModelCall = nextId()
      const waitingLaterModel = requestApproval(laterModelCall, request())
      expect(approvalStates.get(local)).toMatchObject({ batch: local })
      expect(approvalStates.get(laterModelCall)).toMatchObject({ batch: modelCall })

      settleApproval(local, undefined)
      expect(await waitingLocal).toBeUndefined()
      expect(approvalStates.get(local)).toMatchObject({ status: 'settled', decision: undefined })
      await delivered()
      expect(other.received.filter(message => (message.body as { id: string }).id === local)).toEqual([])

      decideApproval(modelCall, { approved: true })
      decideApproval(laterModelCall, { approved: true })
      await Promise.all([waitingModel, waitingLaterModel])
    }
    finally {
      other.close()
    }
  })

  it('refuses a result for a call that never asked', () => {
    expect(() => approvalSettled('call-that-never-asked', { approved: true }, 'Done.')).toThrow()
  })
})
