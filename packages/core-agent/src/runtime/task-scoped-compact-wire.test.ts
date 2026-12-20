import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { Fetch } from '@xsai/shared'

import type { TaskCompactJournal } from '../messages/task-scoped-compact'

import { tool } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { responses } from '@xsai/text-responses'
import { expect, it } from 'vitest'

import { TaskScopedCompact } from '../messages/task-scoped-compact'
import { streamFrom } from './llm-service'

// Single-step requests, completed journal turns, no tools; fetch is injected. Not a Stage production integration.
it.each(['chat-completions', 'responses'] as const)('sends the chosen task through the real %s request serializer', async (protocol) => {
  const journal: TaskCompactJournal = {
    projectId: 'fixture',
    sessionId: 'owner/character/s1',
    generation: 'g1',
    atRequestBoundary: true,
    tasks: [{ id: 'feature', revision: 'branch/f1' }, { id: 'review', revision: 'pr/r1' }],
    entries: [
      { seq: 1, taskId: null, turn: { type: 'system', authority: 'developer', id: 'host', content: [{ type: 'text', text: 'shared fixture rule' }] } },
      { seq: 2, taskId: 'feature', turn: { type: 'user', id: 'f', content: [{ type: 'text', text: 'feature goal: keyboard navigation' }] } },
      { seq: 3, taskId: 'review', turn: { type: 'user', id: 'r', content: [{ type: 'text', text: 'review goal: check draw order' }] } },
      { seq: 4, taskId: 'feature', turn: { type: 'assistant', id: 'findings', status: 'completed', rounds: [
        { id: 'f1', content: [{ type: 'text', text: 'old observation '.repeat(350) }], toolInvocations: [], projectionIssues: [] },
        { id: 'f2', content: [{ type: 'text', text: 'current fixture evidence' }], toolInvocations: [], projectionIssues: [] },
      ] } },
    ],
  }
  const compact = new TaskScopedCompact(() => journal, { softLimitBytes: 1, retainRounds: 1 })
  compact.setMode('synchronous')
  const requests: string[] = []
  const fixtureFetch: Fetch = async (request) => {
    requests.push(await request.text())
    const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
    const events = protocol === 'responses'
      ? [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { status: 'completed', output: [item] } }]
      : [{ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  const provider: GenerationProvider = { generation: model => protocol === 'responses'
    ? { protocol, webSearch: false, model: responses({ model, baseURL: 'https://fixture.invalid/v1/', fetch: fixtureFetch }), config: { model, baseURL: 'https://fixture.invalid/v1/' } }
    : { protocol, model: chat({ model, baseURL: 'https://fixture.invalid/v1/', fetch: fixtureFetch }), config: { model, baseURL: 'https://fixture.invalid/v1/' } } }
  const raw = JSON.stringify(journal)
  for (const task of ['feature', 'review']) {
    compact.select(task)
    const conversation = await compact.prepare({
      scope: 'fixture-provider',
      measureContextBytes: value => new TextEncoder().encode(JSON.stringify(value)).byteLength,
      summarize: async () => 'checked focus order',
    })
    await streamFrom({ model: 'fixture', chatProvider: provider, conversation, options: { supportsTools: false, tools: [] } })
  }
  expect(requests).toHaveLength(2)
  expect(requests[0]).toContain('keyboard navigation')
  expect(requests[0]).toContain('checked focus order')
  expect(requests[0]).toContain('current fixture evidence')
  expect(requests[0]).not.toMatch(/draw order|old observation/)
  expect(requests[1]).toContain('draw order')
  expect(requests[1]).not.toMatch(/keyboard navigation|checked focus order|current fixture evidence/)
  expect(requests.every(request => request.includes('shared fixture rule'))).toBe(true)
  expect(JSON.stringify(journal)).toBe(raw)
})

it('rejects Responses with provider-managed tools before any task-scoped network request', async () => {
  let dispatched = false
  const fetch: Fetch = async () => {
    dispatched = true
    return new Response()
  }
  const chatProvider: GenerationProvider = {
    generation: model => ({ protocol: 'responses', webSearch: true, model: responses({ model, baseURL: 'https://fixture.invalid/v1/', fetch }), config: { model, baseURL: 'https://fixture.invalid/v1/' } }),
  }
  const conversation = { turns: [] }
  await expect(streamFrom({
    model: 'fixture',
    chatProvider,
    conversation,
    options: {
      contextDispatch: { scope: 'bound-task', assertCurrent: () => {} },
    },
  })).rejects.toThrow(/provider-managed tools/)
  expect(dispatched).toBe(false)
})

it.each([false, true])('reports exact tool exposure at the scoped dispatch boundary (%s)', async (withTool) => {
  const wire: unknown[] = []
  const exposure: boolean[] = []
  const fetch: Fetch = async (request) => {
    const payload: unknown = JSON.parse(await request.text())
    wire.push(payload)
    const body = { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(body)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  }
  const provider: GenerationProvider = {
    generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://fixture.invalid/v1/', fetch }), config: { model, baseURL: 'https://fixture.invalid/v1/' } }),
  }
  await streamFrom({
    model: 'fixture',
    chatProvider: provider,
    conversation: { turns: [{ type: 'user', id: 'goal', content: [{ type: 'text', text: 'Task request.' }] }] },
    options: {
      contextDispatch: { scope: 'bound-task', assertCurrent: () => {}, onDispatch: (toolsAvailable) => { exposure.push(toolsAvailable) } },
      ...(withTool ? { tools: [tool({ name: 'observe', inputSchema: { type: 'object', properties: {} }, execute: () => 'no effect' })] } : {}),
    },
  })
  expect(wire).toHaveLength(1)
  expect(exposure).toEqual([withTool])
  if (withTool)
    expect(wire[0]).toMatchObject({ tools: [{ function: { name: 'observe' } }] })
  else
    expect(wire[0]).not.toHaveProperty('tools')
})
