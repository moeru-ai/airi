import type { LaunchRuntime } from './launcher'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { stepIds } from './contracts'
import { Launcher } from './launcher'

class Runtime implements LaunchRuntime {
  start = vi.fn<LaunchRuntime['start']>(async () => {})
  check = vi.fn<LaunchRuntime['check']>(async () => true)
}

async function pendingBrowser(launcher: Launcher) {
  await vi.waitFor(() => expect(launcher.snapshot().bridgeUrl).toBeDefined())
}

afterEach(() => vi.useRealTimers())

describe('local startup queue', () => {
  it('expires missing browser confirmation and rejects late results', async () => {
    vi.useFakeTimers()
    const launcher = new Launcher(new Runtime())
    const run = launcher.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(launcher.snapshot().bridgeUrl).toBeDefined()
    await vi.advanceTimersByTimeAsync(240_000)
    await run
    expect(launcher.snapshot().ready).toBe(false)
    expect(launcher.snapshot().steps.at(-1)?.error).toBe('browser-timeout')
    expect(launcher.confirmBrowser({ ok: true })).toBe(false)
  })

  it('releases pending browser work on controller shutdown', async () => {
    const launcher = new Launcher(new Runtime())
    const run = launcher.start()
    await pendingBrowser(launcher)
    launcher.dispose()
    await run
    expect(launcher.snapshot().ready).toBe(false)
    expect(launcher.snapshot().steps.at(-1)?.error).toBe('controller-stopped')
  })

  it('waits for each readiness check and browser confirmation', async () => {
    const runtime = new Runtime()
    let release: ((ready: boolean) => void) | undefined
    runtime.check.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    const launcher = new Launcher(runtime)
    const run = launcher.start()
    await vi.waitFor(() => expect(release).toBeDefined())
    expect(runtime.start.mock.calls.map(([id]) => id)).toEqual(['db'])
    release?.(true)
    await pendingBrowser(launcher)
    expect(runtime.start.mock.calls.map(([id]) => id)).toEqual(stepIds)
    expect(launcher.snapshot().ready).toBe(false)
    expect(launcher.confirmBrowser({ ok: true })).toBe(true)
    await run
    expect(launcher.snapshot().ready).toBe(true)
    expect(launcher.confirmBrowser({ ok: true })).toBe(false)
  })

  it('joins duplicate starts and rotates the session only for a new run', async () => {
    const launcher = new Launcher(new Runtime())
    const previous = launcher.snapshot().session
    const first = launcher.start()
    expect(launcher.start()).toBe(first)
    expect(launcher.snapshot().session).not.toBe(previous)
    await pendingBrowser(launcher)
    launcher.confirmBrowser({ ok: false, error: 'chat' })
    await first
    expect(launcher.snapshot().steps.at(-1)?.error).toBe('chat')
  })

  it('stops at a failed service and checks the full chain on retry', async () => {
    const runtime = new Runtime()
    runtime.start.mockImplementationOnce(async () => {
      throw new Error('docker-failed')
    })
    const launcher = new Launcher(runtime)
    await launcher.start()
    expect(runtime.start.mock.calls.map(([id]) => id)).toEqual(['db'])
    expect(launcher.snapshot().steps[0].status).toBe('error')
    expect(launcher.snapshot().steps[1].status).toBe('queued')
    const retry = launcher.start()
    await pendingBrowser(launcher)
    launcher.confirmBrowser({ ok: true })
    await retry
    expect(runtime.start.mock.calls.map(([id]) => id)).toEqual(['db', ...stepIds])
    expect(launcher.snapshot().ready).toBe(true)
  })

  it('invalidates the dependent suffix after lost readiness', async () => {
    const runtime = new Runtime()
    const launcher = new Launcher(runtime)
    const run = launcher.start()
    await pendingBrowser(launcher)
    launcher.confirmBrowser({ ok: true })
    await run
    runtime.check.mockImplementation(async id => id !== 'redis')
    await launcher.refresh()
    expect(launcher.snapshot().ready).toBe(false)
    expect(launcher.snapshot().steps[0].status).toBe('ready')
    expect(launcher.snapshot().steps[1].error).toBe('lost-readiness')
    expect(launcher.snapshot().steps.slice(2).every(step => step.status === 'unknown')).toBe(true)
  })

  it('does not apply an old monitor result to a new run', async () => {
    const runtime = new Runtime()
    const launcher = new Launcher(runtime)
    const first = launcher.start()
    await pendingBrowser(launcher)
    launcher.confirmBrowser({ ok: true })
    await first
    let release: ((ready: boolean) => void) | undefined
    runtime.check.mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve
    }))
    const refresh = launcher.refresh()
    const next = launcher.start()
    release?.(false)
    await refresh
    await pendingBrowser(launcher)
    launcher.confirmBrowser({ ok: true })
    await next
    expect(launcher.snapshot().ready).toBe(true)
  })
})
