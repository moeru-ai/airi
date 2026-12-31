import type { ElectronMainContextExtensions, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { WebContents } from 'electron'

import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'

import { createContext, defineInvoke } from '@moeru/eventa'
import { expect, it, vi } from 'vitest'

import { memoryCommitted, memoryDelivery, memoryInvalidate, memoryRead, memoryRelease, memoryRoute } from '../../../shared/eventa/memory'
import { MemoryHost } from './memory-host'
import { registerMemoryHostHandlers } from './memory-ipc'

const scope = { user: 'account', character: 'character', session: 'one' }
const text = 'Tea please'
const body = JSON.stringify({ model: 'example', stream: true, messages: [{ role: 'user', content: text }] })

async function setup(sharing: boolean, tools: string[] = [], status = 200) {
  const received: string[] = []
  const server = createServer(async (request, response) => {
    let content = ''
    for await (const chunk of request)
      content += chunk.toString()
    received.push(content)
    response.statusCode = status
    if (tools.length && received.length === 1) {
      const calls = tools.map((id, index) => ({ id, index, type: 'function', function: { name: 'lookup', arguments: '{}' } }))
      const data = { choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] }
      response.end(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`)
      return
    }
    response.end('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing test port')
  const base = `http://127.0.0.1:${address.port}/v1/`
  const context = createContext<ElectronMainContextExtensions, ElectronMainEmitOptions>()
  const host = new MemoryHost()
  vi.spyOn(host, 'status').mockReturnValue({ state: 'ready', generation: 'owner', enabled: true, formation: true, recall: true })
  vi.spyOn(host, 'route').mockResolvedValue('owner')
  const prepare = vi.spyOn(host, 'prepare')
  const committed = vi.spyOn(host, 'committed').mockResolvedValue(true)
  const profile = {
    retire: vi.fn(),
    approveTool: vi.fn(),
    selectForStatus: vi.fn(),
    select: vi.fn(async () => {}),
    matchesTurn: async () => true,
    approve: vi.fn(async () => sharing),
    resetApproval: vi.fn(),
  }
  const first = Object.assign(new EventEmitter(), { id: 1 }) as WebContents
  const second = Object.assign(new EventEmitter(), { id: 2 }) as WebContents
  let sender = first
  registerMemoryHostHandlers(context, host, () => sender, profile)
  const route = defineInvoke(context, memoryRoute)
  const read = defineInvoke(context, memoryRead)
  const commit = defineInvoke(context, memoryCommitted)
  const invalidate = defineInvoke(context, memoryInvalidate)
  const generation = (await route({ scope, user: 'first' }))!
  const send = (body: string) => defineInvoke(context, memoryDelivery)({
    generation,
    user: 'first',
    text,
    body,
    endpoint: `${base}chat/completions`,
    headers: {},
    selection: { provider: 'configured', base, model: 'example', protocol: 'chat' },
  })
  const result = await send(body)
  return {
    host,
    first,
    send,
    read,
    result,
    received,
    profile,
    prepare,
    committed,
    invalidate,
    route,
    generation,
    release: defineInvoke(context, memoryRelease),
    commit: () => commit({ generation, user: 'first', assistant: 'reply' }),
    close() {
      first.emit('destroyed')
      second.emit('destroyed')
      server.close()
    },
    async drain(stream = result!.stream) {
      expect(await read({ stream })).toBeTruthy()
      expect(await read({ stream })).toBeUndefined()
      return commit({ generation, user: 'first', assistant: 'reply' })
    },
    useWindow(window: number) {
      sender = window === 1 ? first : second
    },
  }
}

// https://github.com/moeru-ai/airi/pull/4015#discussion_r5106540423
// ROOT CAUSE: A second route replaced the streaming grant. Hold the owner until commit.
it('keeps another window from selecting over a streaming turn', async ({ onTestFinished }) => {
  const chat = await setup(true)
  onTestFinished(chat.close)
  chat.useWindow(2)
  const next = chat.route({ scope: { ...scope, session: 'two' }, user: 'second' })
  await new Promise(resolve => setImmediate(resolve))
  expect(chat.profile.select).toHaveBeenCalledOnce()
  chat.useWindow(1)
  expect(await chat.drain()).toBe(true)
  expect(await next).toBeTruthy()
})

// https://github.com/moeru-ai/airi/pull/4015#discussion_r5106540423
// ROOT CAUSE: A full queue returned the same result as a verified account route.
// Reject the request so the renderer withholds both memory sources.
it('fails closed on queue overflow without displacing the active window', async ({ onTestFinished }) => {
  const chat = await setup(false)
  onTestFinished(chat.close)
  const waiting = Array.from({ length: 16 }, (_, index) => {
    chat.useWindow(index % 2 + 1)
    return chat.route({ scope: { ...scope, session: 'queued' }, user: `turn-${index}` }).catch(() => undefined)
  })
  await expect(chat.route({ scope, user: 'overflow' })).rejects.toThrow('Memory route unavailable')
  for (const window of [1, 2]) {
    chat.useWindow(window)
    await chat.invalidate({ session: 'queued' })
  }
  await Promise.all(waiting)
  chat.useWindow(1)
  expect(await chat.drain()).toBe(true)
  expect(chat.committed).toHaveBeenCalledOnce()
})

// https://github.com/moeru-ai/airi/pull/4015#discussion_r5106540426
// ROOT CAUSE: Refusal bypassed completion tracking. Send the original request through the same reader.
it('tracks the original request for local formation after sharing is declined', async ({ onTestFinished }) => {
  const chat = await setup(false)
  onTestFinished(chat.close)
  expect(chat.profile.approve).toHaveBeenCalledOnce()
  expect(chat.prepare).not.toHaveBeenCalled()
  expect(chat.result?.shared).toBe(false)
  expect(chat.received).toEqual([body])
  expect(await chat.drain()).toBe(true)
  expect(chat.committed).toHaveBeenCalledWith('owner', 'first', 'reply', undefined, { text, reply: 'OK' })
})

// https://github.com/moeru-ai/airi/pull/4015#discussion_r5106656500
// ROOT CAUSE: The first tool response consumed the entire grant. Only the final assistant reply proves completion.
it.for([1, 2])('commits only the final response after %i local tool calls', async (count, { onTestFinished }) => {
  const ids = ['a', 'b'].slice(0, count)
  const chat = await setup(true, ids)
  onTestFinished(chat.close)
  expect(await chat.drain()).toBe(false)
  const request = JSON.parse(body)
  request.messages.push({
    role: 'assistant',
    tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'lookup', arguments: '{}' } })),
  }, ...ids.map(id => ({ role: 'tool', tool_call_id: id, content: 'result' })))
  const wrong = structuredClone(request)
  wrong.messages.at(-1).tool_call_id = 'unrelated'
  expect(await chat.send(JSON.stringify(wrong))).toBeUndefined()
  const final = await chat.send(JSON.stringify(request))
  expect(final?.shared).toBe(false)
  expect(await chat.drain(final!.stream)).toBe(true)
  expect(await chat.commit()).toBe(false)
  expect(chat.committed).toHaveBeenCalledExactlyOnceWith('owner', 'first', 'reply', undefined, { text, reply: 'OK' })
})

it.for(['cancel', 'switch', 'close', 'worker', 'withdraw'] as const)('releases an unfinished turn on %s without a receipt', async (reason, { onTestFinished }) => {
  const chat = await setup(false)
  onTestFinished(chat.close)
  const stream = chat.result!.stream
  if (reason === 'cancel') {
    await chat.read({ stream, cancel: true })
  }
  else if (reason === 'switch') {
    await chat.invalidate({ session: scope.session, next: 'two' })
  }
  else if (reason === 'close') {
    chat.first.emit('destroyed')
  }
  else {
    const status = chat.host.status()
    vi.mocked(chat.host.status).mockReturnValueOnce(reason === 'worker' ? { ...status, state: 'recovering' } : { ...status, formation: false })
    await expect(chat.read({ stream })).rejects.toThrow('Expired provider stream')
  }
  expect(await chat.commit()).toBe(false)
  expect(chat.committed).not.toHaveBeenCalled()
  chat.useWindow(2)
  const next = await chat.route({ scope: { ...scope, session: 'two' }, user: 'second' })
  expect(next).toBeTruthy()
  await chat.release(chat.generation)
  expect(next).not.toBe(chat.generation)
})

it('rejects an HTTP error even with a complete assistant event', async ({ onTestFinished }) => {
  const chat = await setup(false, [], 500)
  onTestFinished(chat.close)
  expect(await chat.drain()).toBe(false)
  expect(chat.committed).not.toHaveBeenCalled()
})

it('drops a queued selection when its window switches away without cancelling the active stream', async ({ onTestFinished }) => {
  const chat = await setup(true)
  onTestFinished(chat.close)
  chat.useWindow(2)
  const queued = chat.route({ scope: { ...scope, session: 'two' }, user: 'second' }).catch(() => undefined)
  await chat.invalidate({ session: 'two', next: 'three' })
  chat.useWindow(1)
  expect(await chat.drain()).toBe(true)
  expect(await queued).toBeUndefined()
  expect(chat.profile.select).not.toHaveBeenCalledWith(expect.anything(), 'two')
})
