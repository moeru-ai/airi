import type { GenerationProvider } from '@proj-airi/provider-inference'

import type { TaskCompactJournal } from '../messages/task-scoped-compact'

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
  const fixtureFetch: typeof globalThis.fetch = async (_url, init) => {
    requests.push(String(init?.body))
    const item = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }
    const events = protocol === 'responses'
      ? [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { output: [item] } }]
      : [{ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  const provider: GenerationProvider = { generation: model => protocol === 'responses'
    ? { protocol, webSearch: false, config: { model, baseURL: 'https://fixture.invalid/v1/', fetch: fixtureFetch } }
    : { protocol, config: { model, baseURL: 'https://fixture.invalid/v1/', fetch: fixtureFetch } } }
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
