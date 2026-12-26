import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createCompactPriority } from './compact-priority'

const options = { quietMs: 10, waitMs: 200, runMs: 100 }

describe('background Compact priority', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits for every foreground lease including the actual stream and tool receipt', async () => {
    const priority = createCompactPriority(options)
    const releaseQueued = priority.beginForeground()
    const receipt = Promise.withResolvers<void>()
    const stream = priority.withForeground(() => receipt.promise)
    const summarize = vi.fn(async () => 'summary')
    const pending = priority.summarize(summarize, new AbortController().signal)

    releaseQueued()
    releaseQueued()
    await vi.advanceTimersByTimeAsync(40)
    expect(summarize).not.toHaveBeenCalled()

    receipt.resolve()
    await stream
    await vi.advanceTimersByTimeAsync(10)
    expect(await pending).toBe('summary')
    expect(summarize).toHaveBeenCalledOnce()
  })

  it('gives another foreground turn priority during the quiet window', async () => {
    const priority = createCompactPriority(options)
    const summarize = vi.fn(async () => 'summary')
    const pending = priority.summarize(summarize, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(9)
    const release = priority.beginForeground()
    await vi.advanceTimersByTimeAsync(20)
    expect(summarize).not.toHaveBeenCalled()
    release()
    await vi.advanceTimersByTimeAsync(10)
    expect(await pending).toBe('summary')
  })

  it('rejects a preempted result but does not double-dispatch if local transport ignores abort', async () => {
    const priority = createCompactPriority(options)
    const previous = Promise.withResolvers<string>()
    const first = vi.fn((_signal: AbortSignal) => previous.promise)
    const yielded = priority.summarize(first, new AbortController().signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(10)
    expect(first).toHaveBeenCalledOnce()

    await priority.withForeground(async () => {})
    expect(first.mock.calls[0]![0].aborted).toBe(true)
    expect(await yielded).toMatchObject({ message: 'Background Compact yielded to a foreground request' })
    const second = vi.fn(async () => 'second')
    const queued = priority.summarize(second, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(30)
    expect(second).not.toHaveBeenCalled()
    previous.resolve('late result')
    await vi.advanceTimersByTimeAsync(10)
    expect(await queued).toBe('second')
  })

  it('drops queued parent aborts and expires queued jobs without calling their transports', async () => {
    const priority = createCompactPriority(options)
    const release = priority.beginForeground()
    const parent = new AbortController()
    const summarize = vi.fn(async () => 'should not dispatch')
    const cancelled = priority.summarize(summarize, parent.signal).catch(error => error)
    const expired = priority.summarize(summarize, new AbortController().signal).catch(error => error)
    parent.abort(new Error('parent aborted'))
    expect(await cancelled).toMatchObject({ message: 'parent aborted' })
    await vi.advanceTimersByTimeAsync(200)
    expect(await expired).toMatchObject({ message: 'Background Compact waited too long for foreground traffic' })
    release()
    await vi.advanceTimersByTimeAsync(10)
    expect(summarize).not.toHaveBeenCalled()
  })

  it('invalidates queued and running work on reset and releases the slot only at local settlement', async () => {
    const priority = createCompactPriority(options)
    const transport = Promise.withResolvers<string>()
    const running = priority.summarize(() => transport.promise, new AbortController().signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(10)
    const stale = vi.fn(async () => 'stale')
    const queued = priority.summarize(stale, new AbortController().signal).catch(error => error)
    priority.reset()
    expect(await running).toMatchObject({ message: 'Background Compact scheduling reset' })
    expect(await queued).toMatchObject({ message: 'Background Compact scheduling reset' })
    const fresh = vi.fn(async () => 'fresh')
    const next = priority.summarize(fresh, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(20)
    expect(stale).not.toHaveBeenCalled()
    expect(fresh).not.toHaveBeenCalled()
    transport.resolve('ignored')
    await vi.advanceTimersByTimeAsync(10)
    expect(await next).toBe('fresh')
  })

  it('times out a running summary without claiming it has stopped remotely', async () => {
    const priority = createCompactPriority(options)
    const transport = Promise.withResolvers<string>()
    const first = vi.fn((_signal: AbortSignal) => transport.promise)
    const timeout = priority.summarize(first, new AbortController().signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(110)
    expect(await timeout).toMatchObject({ message: 'Background Compact reached its run limit' })
    expect(first.mock.calls[0]![0].aborted).toBe(true)

    const second = vi.fn(async () => 'next')
    const next = priority.summarize(second, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(20)
    expect(second).not.toHaveBeenCalled()
    transport.reject(new Error('transport ended'))
    await vi.advanceTimersByTimeAsync(10)
    expect(await next).toBe('next')
  })

  it('releases a foreground scope after a synchronous or asynchronous failure', async () => {
    const priority = createCompactPriority(options)
    const synchronous = priority.withForeground(() => {
      throw new Error('sync failure')
    })
    const hold = Promise.withResolvers<void>()
    const asynchronous = priority.withForeground(() => hold.promise)
    const rejected = expect(asynchronous).rejects.toThrow('async failure')
    await expect(synchronous).rejects.toThrow('sync failure')
    const summarize = vi.fn(async () => 'after failure')
    const next = priority.summarize(summarize, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(30)
    expect(summarize).not.toHaveBeenCalled()
    hold.reject(new Error('async failure'))
    await rejected
    await vi.advanceTimersByTimeAsync(10)
    expect(await next).toBe('after failure')
  })
})
