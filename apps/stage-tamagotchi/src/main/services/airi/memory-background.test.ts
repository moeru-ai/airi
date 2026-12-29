import process from 'node:process'

import { expect, it, vi } from 'vitest'

import { openLocalMemory } from '../../../../resources/local-memory'

it.runIf(process.platform === 'win32' && process.arch === 'x64' && process.versions.node === '26.12.1')('defers background work during contention and stops on an owner fault', async () => {
  const step = vi.fn()
    .mockRejectedValueOnce(new Error('memory-overload'))
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('memory-unavailable'))
  const failed = vi.fn()
  const writing = Promise.withResolvers<void>()
  const scope = { user: 'local', character: 'card', session: 'session' }
  const ingest = vi.fn().mockRejectedValueOnce(new Error('memory-overload')).mockImplementation(() => writing.promise)
  class Owner {
    formationStep = step
    ingest = ingest
    stop = vi.fn()
  }
  const host = openLocalMemory(Owner, {
    root: 'runtime',
    profile: 'isolated',
    selection: () => ({ scope, formation: true }),
    committed: () => ({ event: { scope, turn: 'one' } }),
    count: vi.fn(),
    active: vi.fn(),
    confirm: vi.fn(),
    permits: vi.fn(),
    signal: new AbortController().signal,
  })
  vi.useFakeTimers()
  try {
    host.startBackground(failed)
    const receipt = host.ingest('one')
    await vi.advanceTimersByTimeAsync(1000)
    expect(ingest).toHaveBeenCalledTimes(2)
    expect(step).not.toHaveBeenCalled()
    writing.resolve()
    await receipt
    await vi.advanceTimersByTimeAsync(2000)
    expect(step).toHaveBeenCalledTimes(2)
    expect(failed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(failed).toHaveBeenCalledOnce()
    expect(step).toHaveBeenCalledTimes(3)
  }
  finally {
    writing.resolve()
    await host.stop()
    vi.useRealTimers()
  }
})
