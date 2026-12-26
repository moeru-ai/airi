import { open, realpath } from 'node:fs/promises'
import { dirname } from 'node:path'

import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { buildTraceContracts } from './agent-execution'
import { createDrawingExportSession } from './drawing-export-session'
import { reserveDrawings } from './private-drawing-files'

vi.mock(import('node:fs/promises'), { spy: true })

function delivery(event: 'executed' | 'denied' | 'dispatching' = 'executed') {
  return buildTraceContracts({
    event,
    toolName: 'computer_act',
    action: { kind: 'click', input: { x: 8, y: 2 } },
    requiresApproval: true,
    backendResult: { performed: true },
  })
}

async function start(deliveries: Parameters<typeof createDrawingExportSession>[0] = { a: delivery(), b: delivery(), c: delivery() }) {
  const session = await createDrawingExportSession(deliveries)
  onTestFinished(() => session.close())
  return session
}

async function opened(index: number) {
  const result = vi.mocked(open).mock.results[index]
  if (result?.type !== 'return')
    throw new Error('Expected an open drawing handle.')

  return result.value
}

describe('private drawing export session', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('removes every file name and the scratch directory before writing, then reads the same handles from offset zero', async () => {
    const app = await start()
    expect(open).toHaveBeenCalledTimes(3)
    const handles = await Promise.all([opened(0), opened(1), opened(2)])
    for (const [index, handle] of handles.entries()) {
      const [name, flags, mode] = vi.mocked(open).mock.calls[index]
      expect([flags, mode]).toEqual(['wx+', 0o600])
      await expect(realpath(dirname(String(name)))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await handle.stat()).toMatchObject({ nlink: 0, size: 0 })
    }

    expect((await app.verify('c'))[2].result).toBe('unknown')
    expect(await Promise.all([app.publish('a'), app.publish('a')])).toEqual([true, false])
    expect(await app.publish('b')).toBe(true)
    expect(await app.publish('c')).toBe(true)
    expect(app.snapshot().map(step => step.result)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(await Promise.all(handles.map(async handle => (await handle.stat()).size))).toEqual([91, 95, 97])
    expect(app.metrics()).toEqual({ writeAttempts: 3, published: 3, reads: 0, readSuccesses: 0, digests: {} })

    await app.verify('a')
    await app.verify('b')
    app.setConnected(false)
    expect((await app.verify('c')).map(step => step.result)).toEqual(['verified', 'verified', 'unknown'])
    app.setConnected(true)
    expect(app.metrics().reads).toBe(2)
    expect((await app.verify('c')).map(step => step.result)).toEqual(['verified', 'verified', 'verified'])
    expect((await app.verify('c'))[2].result).toBe('verified')
    expect(app.metrics()).toMatchObject({ writeAttempts: 3, published: 3, reads: 4, readSuccesses: 4 })
    expect(open).toHaveBeenCalledTimes(3)
    await app.close()
    expect(handles.every(handle => handle.fd === -1)).toBe(true)
    expect(app.snapshot().every(step => step.result === 'unknown' && step.dispatch === 'unknown')).toBe(true)
  })

  it('never publishes missing, denied or ambiguous dispatches', async () => {
    const app = await start({ a: delivery('denied'), b: delivery('dispatching') })
    expect(await Promise.all([app.publish('a'), app.publish('b'), app.publish('c')])).toEqual([false, false, false])
    expect((await app.verify('c')).map(step => step.result)).toEqual(['not_run', 'unknown', 'unknown'])
    expect(app.metrics()).toMatchObject({ writeAttempts: 0, reads: 0 })
  })

  it('retires only the edited revision and drops a pending read even if the connection comes back', async () => {
    const app = await start()
    await app.publish('a')
    await app.publish('b')
    await app.verify('a')
    const disconnected = app.verify('b')
    app.setConnected(false)
    app.setConnected(true)
    expect((await disconnected)[1].result).toBe('unknown')
    const pending = app.verify('b')
    app.edit('b')
    expect(await pending).toMatchObject([
      { result: 'verified' },
      { result: 'unknown', freshness: 'changed' },
      { result: 'unknown', freshness: 'unchanged' },
    ])
    expect(await app.publish('b')).toBe(false)
    expect((await app.verify('b'))[1].result).toBe('unknown')
    expect(app.metrics().writeAttempts).toBe(2)
  })

  it('discards a replaced execution and cannot use a previous delivery to write in a second session', async () => {
    const original = delivery()
    const current = { a: original }
    const first = await start(current)
    await first.publish('a')
    expect((await first.verify('a'))[0].result).toBe('verified')
    current.a = delivery()
    expect(first.snapshot()[0]).toMatchObject({ result: 'unknown', freshness: 'changed' })
    current.a = original
    expect((await first.verify('a'))[0].result).toBe('unknown')
    await first.close()
    const next = await start(current)
    expect(await next.publish('a')).toBe(false)
    expect((await next.verify('a'))[0].result).toBe('unknown')
    expect(next.metrics()).toMatchObject({ writeAttempts: 0, reads: 0 })
  })

  it('does not retry an interrupted publication or turn historical metrics into proof', async () => {
    const app = await start()
    const publishing = app.publish('c')
    app.setConnected(false)
    app.setConnected(true)
    expect(await publishing).toBe(false)
    app.metrics().digests.c = 'not proof'
    expect(await app.publish('c')).toBe(false)
    expect((await app.verify('c'))[2].result).toBe('unknown')
    expect(app.metrics()).toEqual({ writeAttempts: 1, published: 0, reads: 0, readSuccesses: 0, digests: {} })
  })

  it('removes a prior positive result on unavailable storage and closes during another read', async () => {
    const app = await start()
    await app.publish('a')
    await app.publish('b')
    expect((await app.verify('a'))[0].result).toBe('verified')
    await (await opened(0)).close()
    expect((await app.verify('a'))[0].result).toBe('unknown')
    const pending = app.verify('b')
    await app.close()
    app.setConnected(true)
    expect((await pending).every(step => step.result === 'unknown')).toBe(true)
    expect(await app.publish('c')).toBe(false)
    expect(app.metrics().writeAttempts).toBe(2)
  })

  it('removes the empty reservation if its read-only observer cannot open it', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(open).mockImplementationOnce(actual.open).mockRejectedValueOnce(new Error('reader unavailable'))
    await expect(reserveDrawings(['a'], new Map())).rejects.toThrow('Could not reserve private drawing files.')
    const [name] = vi.mocked(open).mock.calls[0]
    expect((await opened(0)).fd).toBe(-1)
    await expect(realpath(dirname(String(name)))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('closes partial reservations when the next exclusive open fails', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(open).mockImplementationOnce(actual.open).mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(start()).rejects.toThrow('Could not reserve private drawing files.')
    expect((await opened(0)).fd).toBe(-1)
    expect(open).toHaveBeenCalledTimes(2)
  })
})
