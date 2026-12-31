import type { McpResourceReceipt, McpResourceUpdate } from '../../../../shared/eventa/mcp-resources'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ListResourcesRequestSchema, ReadResourceRequestSchema, ResourceUpdatedNotificationSchema, SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { McpResourceSubscriptions } from './resource-subscriptions'

const uri = 'build://status'
const config = { command: 'build-server' }

describe('mcpResourceSubscriptions', () => {
  const deliver = vi.fn<(update: McpResourceUpdate) => Promise<McpResourceReceipt>>()
  let resources: McpResourceSubscriptions
  const clients: Client[] = []

  beforeEach(() => {
    deliver.mockReset().mockResolvedValue({ goneSessionIds: [] })
    resources = new McpResourceSubscriptions(deliver)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all(clients.splice(0).map(client => client.close()))
  })

  /** Connects a real SDK server. `read` is a mock, so a test can hold or change the text of a read. */
  async function startServer(serverName: string, options: { subscribe?: boolean, refuse?: boolean, read?: () => Promise<object[]> } = {}) {
    const state = { text: 'passed', refuse: options.refuse ?? false }
    const calls: string[] = []
    const read = vi.fn(options.read ?? (async () => [{ uri, text: state.text }]))
    const server = new Server({ name: serverName, version: '1.0.0' }, { capabilities: { resources: { subscribe: options.subscribe ?? true } } })
    server.setRequestHandler(ReadResourceRequestSchema, async () => ({ contents: await read() }) as never)
    server.setRequestHandler(ListResourcesRequestSchema, async ({ params }) => params?.cursor
      ? { resources: [{ uri: 'build://log', name: 'Log' }] }
      : { resources: [{ uri, name: 'Status', size: 6 }], nextCursor: 'next' })
    server.setRequestHandler(SubscribeRequestSchema, async () => {
      calls.push('subscribe')
      if (state.refuse)
        throw new Error('refused')
      return {}
    })
    server.setRequestHandler(UnsubscribeRequestSchema, async () => {
      calls.push('unsubscribe')
      if (state.refuse)
        throw new Error('refused')
      return {}
    })
    const client = new Client({ name: 'test', version: '1.0.0' })
    clients.push(client)
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params }) => resources.markUpdated(serverName, client, params.uri))
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    resources.connect(serverName, client, config)
    return {
      calls,
      client,
      read,
      server,
      state,
      async change(text: string, changedUri = uri) {
        state.text = text
        await server.sendResourceUpdated({ uri: changedUri })
      },
    }
  }

  const follow = (sessionId: string, serverName = 'build') => resources.subscribe({ serverName, uri, sessionId })

  it('delivers a change only to the conversations that follow that resource on that server', async () => {
    const build = await startServer('build')
    await startServer('other')
    await follow('session-a')
    await follow('session-b', 'other')
    expect(deliver).not.toHaveBeenCalled()

    await build.change('failed')

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    expect(deliver).toHaveBeenCalledWith({ serverName: 'build', uri, contents: [{ uri, text: 'failed' }], revision: expect.any(Number), sessionIds: ['session-a'] })
  })

  it('shares one server subscription until the last conversation leaves', async () => {
    const build = await startServer('build')
    await Promise.all([follow('session-a'), follow('session-b')])
    expect(build.calls).toEqual(['subscribe'])

    resources.unsubscribe({ serverName: 'build', uri, sessionId: 'session-a' })
    expect(resources.list()).toMatchObject([{ sessionIds: ['session-b'], state: 'active' }])
    resources.releaseSessions(['session-b'])
    expect(resources.list()).toEqual([])
    await vi.waitFor(() => expect(build.calls).toEqual(['subscribe', 'unsubscribe']))
  })

  it('subscribes again after an unsubscribe that is still in progress', async () => {
    const build = await startServer('build')
    await follow('session-a')
    resources.releaseSessions(['session-a'])
    await follow('session-a')

    expect(build.calls).toEqual(['subscribe', 'unsubscribe', 'subscribe'])
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
  })

  it('rejects and keeps nothing when the server or the current content is not acceptable', async () => {
    await expect(follow('session-a')).rejects.toThrow('is not running')

    const plain = await startServer('build', { subscribe: false })
    await expect(follow('session-a')).rejects.toThrow('does not support resource subscriptions')
    expect(plain.calls).toEqual([])

    const large = await startServer('large', { read: async () => [{ uri, text: 'a'.repeat(16_000) }, { uri, text: 'b'.repeat(385) }] })
    await expect(follow('session-a', 'large')).rejects.toThrow('The resource has 16385 characters. The limit is 16384.')
    await vi.waitFor(() => expect(large.calls).toEqual(['subscribe', 'unsubscribe']))

    await startServer('binary', { read: async () => [{ uri, blob: 'AA==' }] })
    await expect(follow('session-a', 'binary')).rejects.toThrow('binary content')

    await startServer('mixed', { read: async () => [{ uri, text: 'passed' }, { uri, blob: 'AA==' }] })
    await expect(follow('session-a', 'mixed')).rejects.toThrow('binary content')

    await startServer('empty', { read: async () => [] })
    await expect(follow('session-a', 'empty')).rejects.toThrow('The resource has no content.')
    expect(resources.list()).toEqual([])
  })

  it('accepts text of exactly the size limit across all items', async () => {
    await startServer('build', { read: async () => [{ uri, text: 'a'.repeat(16_000) }, { uri, text: 'b'.repeat(384) }] })
    await follow('session-a')
    expect(resources.list()).toMatchObject([{ sessionIds: ['session-a'], state: 'active' }])
  })

  it('ignores an update of a sub-resource', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await build.change('failed', `${uri}/job`)
    // The answer to a later request proves that the client already handled the notification.
    await build.client.listResources()
    expect(build.read).toHaveBeenCalledTimes(1)

    await build.change('fixed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    expect(build.read).toHaveBeenCalledTimes(2)
  })

  it('keeps a subscription removed when the server refuses the unsubscribe', async () => {
    const build = await startServer('build')
    await follow('session-a')
    build.state.refuse = true
    resources.releaseSessions(['session-a'])
    await vi.waitFor(() => expect(build.calls).toEqual(['subscribe', 'unsubscribe']))

    await build.change('failed')
    await build.client.listResources()
    expect(resources.list()).toEqual([])
    expect(build.read).toHaveBeenCalledTimes(1)
    expect(deliver).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/3958
  // ROOT CAUSE:
  // The initial read treated a change as delivered. A queued update now keeps that text unconfirmed.
  it('delivers a change already visible in the initial read (Issue #3958)', async () => {
    const build = await startServer('build')
    const initial = Promise.withResolvers<object[]>()
    build.read.mockReturnValueOnce(initial.promise)
    const following = follow('session-a')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(1))

    await build.change('failed')
    initial.resolve([{ uri, text: 'failed' }])
    await following

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ contents: [{ uri, text: 'failed' }] }))
    expect(build.read).toHaveBeenCalledTimes(2)
  })

  it('reads once more after updates that arrive during a read, and delivers the newest text', async () => {
    const build = await startServer('build')
    await follow('session-a')
    const held = Promise.withResolvers<object[]>()
    build.read.mockReturnValueOnce(held.promise)
    await build.change('failed')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(2))
    await build.change('running')
    await build.change('fixed')
    held.resolve([{ uri, text: 'failed' }])

    await vi.waitFor(() => expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ contents: [{ uri, text: 'fixed' }] })))
    expect(build.read).toHaveBeenCalledTimes(3)
  })

  it('discards a read that ends after the unsubscribe or after the connection closed', async () => {
    const build = await startServer('build')
    for (const stop of [() => resources.releaseSessions(['session-a']), () => resources.disconnect('build', build.client)]) {
      await follow('session-a')
      const held = Promise.withResolvers<object[]>()
      const reads = build.read.mock.calls.length
      build.read.mockReturnValueOnce(held.promise)
      await build.change('failed')
      await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(reads + 1))
      stop()
      held.resolve([{ uri, text: 'late' }])
      // The answer to a later request proves that the client already handled the late read.
      await build.client.listResources()
    }
    expect(deliver).not.toHaveBeenCalled()
  })

  it('does not deliver text that the conversations already have', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await build.change('passed')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(2))
    await build.change('failed')

    await vi.waitFor(() => expect(deliver).toHaveBeenCalled())
    expect(deliver.mock.calls.map(([update]) => update.contents[0].text)).toEqual(['failed'])
  })

  it('reports a content error and recovers with the next update', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await build.change('a'.repeat(16_385))
    await vi.waitFor(() => expect(resources.list()[0].lastError).toContain('16385 characters'))
    expect(deliver).not.toHaveBeenCalled()
    // A retry of the same text cannot succeed.
    expect(build.read).toHaveBeenCalledTimes(2)

    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(resources.list()[0].lastError).toBeUndefined())
  })

  it('retries a failed read and a failed delivery without another notification', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    build.read.mockRejectedValueOnce(new Error('temporary'))
    deliver.mockRejectedValueOnce(new Error('timeout'))
    await build.change('failed')

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2), { timeout: 5_000 })
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ contents: [{ uri, text: 'failed' }] }))
    expect(build.read).toHaveBeenCalledTimes(4)
    const [firstTry, retry] = deliver.mock.calls.map(([update]) => update.revision)
    expect(retry).toBe(firstTry)
    await vi.waitFor(() => expect(resources.list()[0].lastError).toBeUndefined())
  })

  it('corrects a conversation that got an update whose receipt was lost', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // The Stage stores "failed", but its receipt comes too late. The build passes again before the retry.
    deliver.mockImplementationOnce(async () => {
      build.state.text = 'passed'
      throw new Error('timeout')
    })
    await build.change('failed')

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2), { timeout: 5_000 })
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ contents: [{ uri, text: 'passed' }] }))
    const [lost, correction] = deliver.mock.calls.map(([update]) => update.revision)
    expect(correction).toBeGreaterThan(lost)
  })

  it('gives the same text a new revision after the conversation subscribes again', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    resources.releaseSessions(['session-a'])
    build.state.text = 'passed'
    await follow('session-a')
    await build.change('failed')

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2))
    const [earlier, later] = deliver.mock.calls.map(([update]) => update)
    expect(later.contents).toEqual(earlier.contents)
    expect(later.revision).toBeGreaterThan(earlier.revision)
  })

  it('runs one read at a time when updates arrive between retries', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    build.read.mockRejectedValueOnce(new Error('temporary'))
    await build.change('failed')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(2))
    await build.change('running')
    await build.change('fixed')
    resources.stageReady()

    await vi.waitFor(() => expect(deliver).toHaveBeenCalled(), { timeout: 5_000 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(deliver.mock.calls.map(([update]) => update.contents[0].text)).toEqual(['fixed'])
    expect(build.read).toHaveBeenCalledTimes(3)
  })

  it('moves to the new connection when the server restarts between retries', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    build.read.mockRejectedValueOnce(new Error('temporary'))
    await build.change('failed')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(2))
    resources.disconnect('build', build.client)
    await startServer('build', { read: async () => [{ uri, text: 'fixed' }] })

    await vi.waitFor(() => expect(deliver).toHaveBeenCalled(), { timeout: 5_000 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(deliver.mock.calls.map(([update]) => update.contents[0].text)).toEqual(['fixed'])
    expect(build.read).toHaveBeenCalledTimes(2)
  })

  it('sends a new follower only changes after it joins during a retry', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    deliver.mockRejectedValueOnce(new Error('timeout'))
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce())

    await follow('session-b')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIds: ['session-a'] }))

    await build.change('fixed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(3))
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIds: ['session-a', 'session-b'] }))
  })

  it('does not retry a previous update for a conversation that left and rejoined', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await follow('session-b')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    deliver.mockRejectedValueOnce(new Error('timeout'))
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce())

    resources.releaseSessions(['session-a'])
    await follow('session-a')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIds: ['session-b'] }))
  })

  it('ignores a late receipt for a conversation that left and rejoined during delivery', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await follow('session-b')
    const receipt = Promise.withResolvers<McpResourceReceipt>()
    deliver.mockReturnValueOnce(receipt.promise)
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce())

    resources.releaseSessions(['session-a'])
    await follow('session-a')
    receipt.resolve({ goneSessionIds: ['session-a'] })
    await build.change('fixed')

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2))
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIds: ['session-b', 'session-a'] }))
  })

  it('stops the retries when the conversation leaves', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    build.read.mockRejectedValueOnce(new Error('temporary'))
    await build.change('failed')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(2))
    resources.releaseSessions(['session-a'])

    await vi.advanceTimersByTimeAsync(60_000)
    expect(build.read).toHaveBeenCalledTimes(2)
    expect(deliver).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/3958
  // ROOT CAUSE:
  // The last failure hid a queued update. The loop now tracks updates separately from retries.
  it('delivers an update queued during the last failed attempt (Issue #3958)', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const last = Promise.withResolvers<McpResourceReceipt>()
    deliver.mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockReturnValueOnce(last.promise)
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(3), { timeout: 5_000 })

    await build.change('fixed')
    last.reject(new Error('timeout'))

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(4))
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ contents: [{ uri, text: 'fixed' }] }))
  })

  it('stops after the last retry, and delivers the newest text when the Stage returns', async () => {
    const build = await startServer('build')
    await follow('session-a')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    deliver.mockRejectedValue(new Error('The Stage window is not available.'))
    await build.change('failed')
    await vi.waitFor(() => expect(resources.list()[0].lastError).toContain('Stage window'), { timeout: 5_000 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(deliver).toHaveBeenCalledTimes(3)

    build.state.text = 'fixed'
    deliver.mockResolvedValue({ goneSessionIds: [] })
    resources.stageReady()
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(4))
    expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ contents: [{ uri, text: 'fixed' }] }))
  })

  it('subscribes again for a conversation that joins after a failed resume', async () => {
    const build = await startServer('build')
    await follow('session-a')
    resources.disconnect('build', build.client)
    const next = await startServer('build', { refuse: true })
    await vi.waitFor(() => expect(resources.list()[0].lastError).toContain('refused'))

    await expect(follow('session-b')).rejects.toThrow('refused')
    expect(resources.list()).toMatchObject([{ sessionIds: ['session-a'], state: 'suspended' }])

    next.state.refuse = false
    await follow('session-b')
    expect(resources.list()).toMatchObject([{ sessionIds: ['session-a', 'session-b'], state: 'active' }])
    await next.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['session-a', 'session-b'] })))
  })

  it('retries when the Stage returns before the delivery to its earlier page fails', async () => {
    const build = await startServer('build')
    await follow('session-a')
    const earlierPage = Promise.withResolvers<McpResourceReceipt>()
    deliver.mockReturnValueOnce(earlierPage.promise)
    await build.change('failed')
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))

    resources.stageReady()
    earlierPage.reject(new Error('timeout'))
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2), { timeout: 3_000 })
  })

  it('ends the subscriptions of conversations that the Stage reports as gone', async () => {
    const build = await startServer('build')
    await follow('session-a')
    await follow('session-b')
    deliver.mockResolvedValueOnce({ goneSessionIds: ['session-a'] })
    await build.change('failed')
    await vi.waitFor(() => expect(resources.list()[0].sessionIds).toEqual(['session-b']))
  })

  it('drops an unfinished subscription when the connection closes without a replacement', async () => {
    const build = await startServer('build')
    const initial = Promise.withResolvers<object[]>()
    build.read.mockReturnValueOnce(initial.promise)
    const following = follow('session-a')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(1))

    resources.disconnect('build', build.client)
    initial.reject(new Error('read failed'))

    await expect(following).rejects.toThrow('read failed')
    expect(resources.list()).toEqual([])
  })

  // https://github.com/moeru-ai/airi/issues/3958
  // ROOT CAUSE:
  // A stale failure removed conversations from the replacement connection. Only the current setup can now remove them.
  it('keeps both conversations when the initial read fails after recovery (Issue #3958)', async () => {
    const build = await startServer('build')
    const initial = Promise.withResolvers<object[]>()
    build.read.mockReturnValueOnce(initial.promise)
    const first = follow('session-a')
    await vi.waitFor(() => expect(build.read).toHaveBeenCalledTimes(1))
    const second = follow('session-b')

    resources.disconnect('build', build.client)
    const next = await startServer('build')
    await vi.waitFor(() => expect(resources.list()[0].state).toBe('active'))
    initial.reject(new Error('read failed'))
    await Promise.all([expect(first).rejects.toThrow('read failed'), expect(second).rejects.toThrow('read failed')])

    expect(resources.list()).toMatchObject([{ state: 'active', sessionIds: ['session-a', 'session-b'] }])
    await next.change('fixed')
    await vi.waitFor(() => expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({
      contents: [{ uri, text: 'fixed' }],
      sessionIds: ['session-a', 'session-b'],
    })))
    expect(next.calls).toEqual(['subscribe'])
  })

  it('resumes after a reconnect and delivers a change that it missed', async () => {
    const build = await startServer('build')
    await follow('session-a')
    resources.disconnect('build', build.client)
    expect(resources.list()[0].state).toBe('suspended')

    const next = await startServer('build', { read: async () => [{ uri, text: 'failed' }] })
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
    expect(next.calls).toEqual(['subscribe'])
    expect(resources.list()[0].state).toBe('active')

    // The earlier connection has no effect on its replacement.
    resources.disconnect('build', build.client)
    expect(resources.list()[0].state).toBe('active')
  })

  it('retains only the servers with the same enabled config', async () => {
    await startServer('same')
    await startServer('changed')
    await startServer('disabled')
    await startServer('removed')
    for (const name of ['same', 'changed', 'disabled', 'removed'])
      await follow('session-a', name)

    resources.retainServers({ same: { command: 'build-server' }, changed: { command: 'another' }, disabled: { ...config, enabled: false } })
    expect(resources.list().map(({ serverName }) => serverName)).toEqual(['same'])
  })

  it('lists the resources of every page', async () => {
    await startServer('build')
    expect(await resources.listResources('build')).toMatchObject([
      { serverName: 'build', uri, name: 'Status', sizeBytes: 6 },
      { serverName: 'build', uri: 'build://log', name: 'Log' },
    ])
  })

  it('ends the listing at one deadline when the server repeats its cursor', async () => {
    const build = await startServer('build')
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    onTestFinished(() => timeout.mockRestore())
    let pages = 0
    build.server.setRequestHandler(ListResourcesRequestSchema, async () => {
      pages += 1
      if (pages === 3)
        deadline.abort(new Error('deadline'))
      return { resources: [], nextCursor: 'same' }
    })

    await expect(resources.listResources('build')).rejects.toThrow('deadline')
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000)
    expect(pages).toBe(3)
  })
})
