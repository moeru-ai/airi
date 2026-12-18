import type { LanguageModelOptions, Message } from '@xsai/text'

import { tool } from '@xsai/text'
import { expect, it, vi } from 'vitest'

import { createTaskDispatch } from './task-dispatch'

const input: Message[] = [{ role: 'user', content: 'Selected task only' }]
const request: LanguageModelOptions = { input, providerOptions: { responses: { store: false } } }
const localTool = tool({ name: 'local', inputSchema: { type: 'object', properties: {} }, execute: () => 'ok' })

const badRequests: Partial<LanguageModelOptions>[] = [
  { providerOptions: { responses: { store: true } } },
  { providerOptions: { responses: {} } },
  { input: [...input, { role: 'user', content: 'Another task' }] },
  { providerOptions: { responses: { store: false, tools: [{ type: 'web_search' }] } } },
  { tools: [tool({ name: 'remote', inputSchema: { type: 'object', properties: {} } })] },
]

it.each(badRequests)('keeps an unsupported request from reaching even the local model: %j', async (bad) => {
  const guard = createTaskDispatch({ contextDispatch: { scope: 'task-A', assertCurrent: () => {} } })!
  const model = vi.fn(() => new ReadableStream())
  guard.expectInput(input)
  expect(() => guard.wrap(model)({ ...request, ...bad })).toThrow()
  expect(model).not.toHaveBeenCalled()
})

it('passes a stateless request with local tools', async () => {
  const onDispatch = vi.fn()
  const guard = createTaskDispatch({ contextDispatch: { scope: 'task-A', assertCurrent: () => {}, onDispatch } })!
  const model = vi.fn(() => new ReadableStream())
  guard.expectInput(input)
  guard.wrap(model)({ ...request, tools: [localTool] })
  expect(model).toHaveBeenCalledTimes(1)
  expect(onDispatch).toHaveBeenCalledWith(true)
})

it('rechecks the scoped binding at the exact model boundary', async () => {
  const model = vi.fn(() => new ReadableStream())
  let latest = 'task-A'
  const guard = createTaskDispatch({
    contextDispatch: { scope: 'task-A', assertCurrent() {
      if (latest !== 'task-A')
        throw new Error('stale task')
    } },
  })!
  guard.expectInput(input)
  guard.wrap(model)(request)
  latest = 'task-B'
  expect(() => guard.wrap(model)(request)).toThrow('stale task')
  expect(model).toHaveBeenCalledTimes(1)
})
