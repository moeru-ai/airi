import { expect, it, vi } from 'vitest'

import { createTaskDispatch } from './task-dispatch'

const url = new URL('https://fixture.invalid/responses')
const items = [{ type: 'message', role: 'user', content: 'Selected task only' }]
const payload = { input: items, store: false }

it.each([
  { previous_response_id: 'old-remote-id' },
  { conversation: 'other-remote-session' },
  { store: true },
  { input: [...items, { type: 'item_reference', id: 'native-server-only-id' }] },
  { tools: [{ type: 'web_search' }] },
])('keeps an unsupported Responses payload from reaching even the local transport: %j', async (bad) => {
  const guard = createTaskDispatch({ contextDispatch: { scope: 'task-A', assertCurrent: () => {} } }, 'responses')!
  const transport = vi.fn(async () => new Response())
  guard.expectPayload(bad.input ?? items)
  expect(() => guard.fetch(transport)(url, { body: JSON.stringify({ ...payload, ...bad }) })).toThrow()
  expect(transport).not.toHaveBeenCalled()
})

it('rechecks the scoped binding at the exact Responses fetch boundary', async () => {
  const transport = vi.fn(async () => new Response())
  let latest = 'task-A'
  const guard = createTaskDispatch({
    contextDispatch: { scope: 'task-A', assertCurrent() {
      if (latest !== 'task-A')
        throw new Error('stale task')
    } },
  }, 'responses')!
  guard.expectPayload(items)
  await guard.fetch(transport)(url, { body: JSON.stringify(payload) })
  latest = 'task-B'
  expect(() => guard.fetch(transport)(url, { body: JSON.stringify(payload) })).toThrow('stale task')
  expect(transport).toHaveBeenCalledTimes(1)
})
