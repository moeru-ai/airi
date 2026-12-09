import type { ApprovalRequest } from './approval'

import { afterEach, describe, expect, it } from 'vitest'

import { approvalSettled, approvalStates, decideApproval, forgetApproval, holdApproval, requestApproval } from './approval'

function request(kind = 'test-kind'): ApprovalRequest {
  return { kind, labels: { titleKey: 'test.title', approveKey: 'test.approve', rejectKey: 'test.reject' }, units: [{ rows: [{ text: 'A change' }] }] }
}

/** Messages between windows arrive on a later task. */
const delivered = () => new Promise(resolve => setTimeout(resolve, 30))

/** Another window on the same channel. */
function otherWindow() {
  const channel = new BroadcastChannel('airi:approvals')
  const received: unknown[] = []
  channel.addEventListener('message', event => received.push(event.data))
  return { channel, received }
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
      expect(other.received).toContainEqual(expect.objectContaining({ type: 'state', id, status: 'waiting', batch: id }))

      other.received.length = 0
      other.channel.postMessage({ type: 'ask', id })
      other.channel.postMessage({ type: 'ask', id: 'call-of-another-window' })
      await delivered()
      expect(other.received).toEqual([expect.objectContaining({ type: 'state', id, status: 'waiting' })])

      // A decision from another window reaches the call that waits here.
      other.channel.postMessage({ type: 'decide', id, decision: { approved: false } })
      expect(await waiting).toEqual({ approved: false })
    }
    finally {
      other.channel.close()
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
      other.channel.postMessage({ type: 'forget', id })
      await delivered()
      expect(approvalStates.has(id)).toBe(true)

      // The result arrived here too, so the card drops it.
      forgetApproval(id)
      expect(approvalStates.has(id)).toBe(false)
      await delivered()
      expect(other.received).toContainEqual({ type: 'forget', id })

      // Without a card that holds it, the forget of another window drops the state.
      const next = nextId()
      const waitingNext = requestApproval(next, request())
      decideApproval(next, { approved: true })
      await waitingNext
      other.channel.postMessage({ type: 'forget', id: next })
      await delivered()
      expect(approvalStates.has(next)).toBe(false)
    }
    finally {
      other.channel.close()
    }
  })

  it('refuses a result for a call that never asked', () => {
    expect(() => approvalSettled('call-that-never-asked', { approved: true }, 'Done.')).toThrow()
  })
})
