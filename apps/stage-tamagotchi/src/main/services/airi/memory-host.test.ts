import type { ManagementReply } from '@proj-airi/stage-shared/memory-management'

import type { NativePartition } from './memory-host'

import { describe, expect, it, vi } from 'vitest'

import { MemoryHost } from './memory-host'

const policy = { enabled: true, formation: true, recall: false }

function setup() {
  const host = new MemoryHost()
  const owner = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    management: vi.fn(async (): Promise<ManagementReply> => ({ status: 'ok' })),
  }
  const partition = {
    id: 'one',
    scope: { user: 'user', character: 'character', session: 'session' },
    confirm: vi.fn(async () => true),
    save: vi.fn(async () => {}),
    withdraw: vi.fn(async () => {}),
    open: vi.fn(() => owner),
  } satisfies NativePartition
  return { host, owner, partition }
}

describe('native memory authority', () => {
  it('never enables on renderer request alone', async () => {
    const host = new MemoryHost()
    expect((await host.update(host.status().generation, policy)).enabled).toBe(false)
    expect(await host.manage(host.status().generation, { type: 'policy' })).toEqual({ status: 'unavailable' })
    await host.stop()
  })

  describe.runIf(process.platform === 'win32' && process.arch === 'x64')('windows host', () => {
    it('retries overloaded reads within the same generation', async () => {
      const { host, owner, partition } = setup()
      await host.bind(partition)
      const { generation } = await host.update(host.status().generation, policy)
      owner.management.mockResolvedValueOnce({ status: 'overload' })
      expect(await host.manage(generation, { type: 'policy' })).toEqual({ status: 'ok' })
      expect(owner.management).toHaveBeenCalledTimes(2)
      await host.stop()
    })

    it('cancels overloaded reads when the selection changes', async () => {
      const { host, owner, partition } = setup()
      await host.bind(partition)
      const { generation } = await host.update(host.status().generation, policy)
      owner.management.mockResolvedValueOnce({ status: 'overload' })
      const read = host.manage(generation, { type: 'policy' })
      await Promise.resolve()
      await host.bind()
      expect(await read).toEqual({ status: 'cancelled' })
      expect(owner.management).toHaveBeenCalledTimes(1)
      await host.stop()
    })

    it('requires host approval and a durable save before starting', async () => {
      const { host, owner, partition } = setup()
      await host.bind(partition)
      partition.confirm.mockResolvedValueOnce(false)
      await host.update(host.status().generation, policy)
      expect(partition.save).not.toHaveBeenCalled()
      partition.save.mockRejectedValueOnce(new Error('storage full'))
      expect((await host.update(host.status().generation, policy)).state).toBe('recovering')
      expect(owner.start).not.toHaveBeenCalled()
      await host.stop()
    })

    it('discards late confirmation across a scope switch', async () => {
      const { host, partition } = setup()
      await host.bind(partition)
      const confirm = Promise.withResolvers<boolean>()
      partition.confirm.mockReturnValueOnce(confirm.promise)
      const update = host.update(host.status().generation, policy)
      await host.bind(undefined)
      confirm.resolve(true)
      expect((await update).enabled).toBe(false)
      expect(partition.open).not.toHaveBeenCalled()
    })

    it('rejects arbitrary commands and drops a late catalog after replacement', async () => {
      const { host, owner, partition } = setup()
      await host.bind(partition)
      const { generation } = await host.update(host.status().generation, policy)
      expect(await host.manage(generation, { type: 'policy', scope: {} } as never)).toEqual({ status: 'rejected' })
      owner.management.mockClear()
      expect(await host.manage(generation, { type: 'export' } as never)).toEqual({ status: 'rejected' })
      expect(owner.management).not.toHaveBeenCalled()
      const response = Promise.withResolvers<ManagementReply>()
      owner.management.mockReturnValueOnce(response.promise)
      const result = host.manage(generation, { type: 'policy' })
      await host.bind(undefined)
      response.resolve({ status: 'ok' })
      expect(await result).toEqual({ status: 'cancelled' })
      expect(owner.stop).toHaveBeenCalledTimes(1)
    })

    it.each(['user', 'character', 'session'])('cancels a pending forget after a %s switch', async (field) => {
      const { host, owner, partition } = setup()
      await host.bind(partition)
      const { generation } = await host.update(host.status().generation, policy)
      const approval = Promise.withResolvers<boolean>()
      partition.confirm.mockReturnValueOnce(approval.promise)
      const pending = host.manage(generation, { type: 'forget', operation: 'forget-one', selection: [{ item: 'note', expectedRevision: 1 }] })
      expect(partition.confirm).toHaveBeenCalledTimes(2)
      await host.bind({ ...partition, id: 'two', scope: { ...partition.scope, [field]: 'other' } })
      approval.resolve(true)
      expect(await pending).toEqual({ status: 'cancelled' })
      expect(owner.management).not.toHaveBeenCalled()
      await host.stop()
    })

    it('retains one withdrawal ID across failure and rebind', async () => {
      const { host, partition } = setup()
      await host.bind(partition)
      const { generation } = await host.update(host.status().generation, policy)
      partition.withdraw.mockRejectedValueOnce(new Error('worker exited'))
      const result = await host.update(generation, { enabled: false, formation: false, recall: false })
      expect(result.state).toBe('recovering')
      await host.bind(partition)
      expect(partition.withdraw).toHaveBeenCalledTimes(2)
      expect(partition.withdraw.mock.calls[0]).toEqual(partition.withdraw.mock.calls[1])
      expect(host.status().state).toBe('disabled')
      await host.stop()
    })

    it('stops the previous worker before starting its replacement', async () => {
      const { host, owner, partition } = setup()
      await host.bind(partition)
      await host.update(host.status().generation, policy)
      const exit = Promise.withResolvers<void>()
      owner.stop.mockReturnValueOnce(exit.promise)
      const change = host.update(host.status().generation, { ...policy, formation: false })
      await vi.waitFor(() => expect(owner.stop).toHaveBeenCalledOnce())
      expect(owner.start).toHaveBeenCalledOnce()
      exit.resolve()
      expect((await change).formation).toBe(false)
      expect(owner.start).toHaveBeenCalledTimes(2)
      await host.stop()
    })
  })
})
