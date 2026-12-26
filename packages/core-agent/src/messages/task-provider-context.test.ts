import type { Conversation, GenerationRound, ProviderContinuation } from './types'

import { expect, it } from 'vitest'

import { projectTaskProviderContext } from './task-provider-context'

const identity = { sessionId: 'session', taskScope: 'opaque-task' }
const chat = JSON.stringify(['local', 'https://a.invalid/', 'old', identity.sessionId, identity.taskScope])
const current = JSON.stringify(['private', 'https://b.invalid/', 'next', identity.sessionId, identity.taskScope, 'credential-binding'])
const target = { ...identity, protocol: 'responses' as const, scope: current }

function fixture(continuation: ProviderContinuation): Conversation {
  const round: GenerationRound = {
    id: 'round',
    projectionIssues: [],
    content: [{ type: 'text', text: 'Original diagnostic narration.' }, { type: 'tool', invocationId: 'invocation' }],
    modelDecisions: [{ id: 'invocation', callId: 'opaque-old-call', name: 'observe', arguments: '{"visible":"receipt"}' }],
    toolInvocations: [{
      id: 'invocation',
      callId: 'opaque-old-call',
      name: 'observe',
      arguments: '{"visible":"receipt"}',
      execution: { status: 'succeeded', output: [{ type: 'text', text: '{"receipt":"Preserve exact field order","ok":true}' }] },
    }],
    continuation,
  }
  return { turns: [{ type: 'assistant', id: 'step', status: 'completed', rounds: [round] }] }
}

it('rebinds a foreign route’s historical correlation without copying opaque IDs, modifying raw data or dropping receipts', () => {
  const raw = fixture({ protocol: 'chat-completions', scope: chat, data: [
    { role: 'assistant', content: 'Native-only scratch', reasoning_content: 'encrypted-old-reasoning' },
  ] })
  const before = JSON.stringify(raw)
  const projected = projectTaskProviderContext(raw, target)
  const turn = projected.turns[0]
  expect(turn.type).toBe('assistant')
  if (turn.type !== 'assistant')
    return
  const [round] = turn.rounds
  const [call] = round.toolInvocations
  expect(call.callId).toMatch(/^call_airi_history_/)
  expect(round.modelDecisions?.[0].callId).toBe(call.callId)
  expect(call.arguments).toBe('{"visible":"receipt"}')
  expect(call.execution).toEqual({ status: 'succeeded', output: [{ type: 'text', text: '{"receipt":"Preserve exact field order","ok":true}' }] })
  expect(JSON.stringify(projected)).not.toMatch(/Native-only scratch|opaque-old-call|encrypted-old-reasoning/)
  expect(JSON.stringify(raw)).toBe(before)
})

it('keeps encrypted native reasoning only on the exact versioned route and task', () => {
  const raw = fixture({ protocol: 'responses', scope: current, data: [
    { type: 'reasoning', id: 'old-reasoning-id', summary: [], encrypted_content: 'old-native-encrypted' },
  ] })
  expect(JSON.stringify(projectTaskProviderContext(raw, target))).toContain('old-native-encrypted')
  const switched = { ...target, scope: current.replace('credential-binding', 'new-credential') }
  expect(JSON.stringify(projectTaskProviderContext(raw, switched))).not.toMatch(/old-reasoning-id|old-native-encrypted/)
  expect(() => projectTaskProviderContext(raw, { ...switched, taskScope: 'unrelated-task' })).toThrow(/does not belong/)
})

it('rejects an incomplete tool rather than representing pending work as a settled receipt', () => {
  const raw = fixture({ protocol: 'chat-completions', scope: chat, data: [] })
  const turn = raw.turns[0]
  if (turn.type !== 'assistant')
    throw new Error('Missing fixture')
  turn.rounds[0].toolInvocations[0].execution = { status: 'pending' }
  expect(() => projectTaskProviderContext(raw, target)).toThrow(/incomplete/)
})

it('rejects native-only observations on another route instead of silently losing evidence', () => {
  const raw = fixture({ protocol: 'responses', scope: current, data: [
    { type: 'reasoning', id: 'unrenderable', summary: [], encrypted_content: 'private-encrypted' },
  ] })
  const turn = raw.turns[0]
  if (turn.type !== 'assistant')
    throw new Error('Missing fixture')
  turn.rounds[0].content = []
  turn.rounds[0].modelDecisions = []
  turn.rounds[0].toolInvocations = []
  expect(() => projectTaskProviderContext(raw, { ...target, scope: current.replace('credential-binding', 'different') })).toThrow(/native-only/)
})
