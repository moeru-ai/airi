import { afterEach, expect, it, vi } from 'vitest'

import { createCompactPriority } from './compact-priority'

afterEach(() => vi.useRealTimers())

it('gives already queued foreground work the serial path before issuing a summary', async () => {
  vi.useFakeTimers()
  const gate = createCompactPriority({ quietMs: 25 })
  const order: string[] = []
  const releaseA = gate.beginForeground()
  order.push('foreground A')
  const due = gate.summarize(async () => {
    order.push('background')
  }, new AbortController().signal)
  await vi.advanceTimersByTimeAsync(1000)
  expect(order).toEqual(['foreground A'])
  releaseA()
  await vi.advanceTimersByTimeAsync(20)
  const releaseB = gate.beginForeground()
  order.push('foreground B')
  await vi.advanceTimersByTimeAsync(1000)
  expect(order).toEqual(['foreground A', 'foreground B'])
  releaseB()
  await vi.advanceTimersByTimeAsync(25)
  await due
  expect(order).toEqual(['foreground A', 'foreground B', 'background'])
})

it('aborts the client summary on urgent foreground without assuming the remote transport stopped', async () => {
  vi.useFakeTimers()
  const gate = createCompactPriority({ quietMs: 10, waitMs: 100 })
  const remote = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  let started = 0
  const due = gate.summarize(async (seen) => {
    signal = seen
    await remote.promise
  }, new AbortController().signal)
  const aborted = expect(due).rejects.toThrow(/yielded/)
  await vi.advanceTimersByTimeAsync(10)
  expect(signal?.aborted).toBe(false)
  const release = gate.beginForeground()
  expect(signal?.aborted).toBe(true)
  await aborted
  const postponed = gate.summarize(async () => {
    started++
  }, new AbortController().signal)
  const timedOut = expect(postponed).rejects.toThrow(/waited too long/)
  release()
  await vi.advanceTimersByTimeAsync(100)
  await timedOut
  expect(started).toBe(0)
  remote.resolve()
  await vi.advanceTimersByTimeAsync(1)
  const later = gate.summarize(async () => {
    started++
  }, new AbortController().signal)
  await vi.advanceTimersByTimeAsync(10)
  await later
  expect(started).toBe(1)
})

it('discards an externally invalidated queued summary with zero transport starts', async () => {
  vi.useFakeTimers()
  const gate = createCompactPriority()
  const parent = new AbortController()
  const release = gate.beginForeground()
  const operation = vi.fn(async () => 'not needed')
  const due = gate.summarize(operation, parent.signal)
  const aborted = expect(due).rejects.toThrow(/scope changed/)
  parent.abort(new Error('scope changed'))
  release()
  await aborted
  await vi.advanceTimersByTimeAsync(1000)
  expect(operation).not.toHaveBeenCalled()
})
