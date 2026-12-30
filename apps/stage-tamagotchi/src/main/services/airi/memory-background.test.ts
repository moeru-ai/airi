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

it.runIf(process.platform === 'win32' && process.arch === 'x64' && process.versions.node === '26.12.1')('holds reads and admissions until the background write releases authority', async () => {
  const step = Promise.withResolvers<void>()
  const deliver = vi.fn(async () => 'intentional-abstention')
  const read = vi.fn(async () => ({ status: 'ok' }))
  const admit = vi.fn(async () => ({ status: 'queued' }))
  const scope = { user: 'local', character: 'card', session: 'session' }
  class Owner {
    formationStep = () => step.promise
    deliver = deliver
    management = read
    ingest = admit
    stop = vi.fn()
  }
  const host = openLocalMemory(Owner, {
    root: 'runtime',
    profile: 'isolated',
    selection: () => ({ scope, enabled: true, formation: true, recall: true, disclosure: true }),
    committed: () => ({ event: { scope, turn: 'one' } }),
    count: vi.fn(),
    active: () => true,
    confirm: vi.fn(),
    permits: () => true,
    signal: new AbortController().signal,
  })
  vi.useFakeTimers()
  try {
    host.startBackground(vi.fn())
    await vi.advanceTimersByTimeAsync(1000)
    const route = { protocol: 'chat', endpoint: 'https://example.com/chat' }
    const send = vi.fn(() => 'reply')
    const request = { method: 'POST', body: '{}' }
    const expired = host.transport({ route }, send)(route.endpoint, request)
    await vi.advanceTimersByTimeAsync(26)
    await expect(expired).resolves.toBe('reply')
    expect(deliver).not.toHaveBeenCalled()
    const waiting = host.transport({ route }, send)(route.endpoint, request)
    const pending = host.management({ type: 'policy' }, new AbortController().signal)
    const receipt = host.ingest('one')
    expect(read).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()
    step.resolve()
    await expect(waiting).resolves.toBe('reply')
    expect(deliver).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
    await expect(pending).resolves.toEqual({ status: 'ok' })
    await expect(receipt).resolves.toEqual({ status: 'queued' })
  }
  finally {
    step.resolve()
    await host.stop()
    vi.useRealTimers()
  }
})

it.runIf(process.platform === 'win32' && process.arch === 'x64' && process.versions.node === '26.12.1')('offers only supported protocols to the memory owner', async () => {
  const deliver = vi.fn(async () => 'intentional-abstention')
  class Owner {
    deliver = deliver
    stop = vi.fn()
  }
  const scope = { user: 'local', character: 'card', session: 'session' }
  const host = openLocalMemory(Owner, {
    root: 'runtime',
    profile: 'isolated',
    selection: () => ({ scope, enabled: true, formation: true, recall: true, disclosure: true }),
    committed: vi.fn(),
    count: vi.fn(),
    active: () => true,
    confirm: vi.fn(),
    permits: () => true,
    signal: new AbortController().signal,
  })
  try {
    for (const protocol of ['chat', 'responses', 'unknown', 'gemini']) {
      deliver.mockClear()
      const route = { protocol, endpoint: 'https://example.com/generate' }
      const send = vi.fn(() => 'reply')
      const request = { method: 'POST', body: '{}' }
      await expect(host.transport({ route }, send)(route.endpoint, request)).resolves.toBe('reply')
      expect(deliver, protocol).toHaveBeenCalledTimes(protocol === 'unknown' ? 0 : 1)
      expect(send).toHaveBeenCalledOnce()
    }
  }
  finally {
    await host.stop()
  }
})
