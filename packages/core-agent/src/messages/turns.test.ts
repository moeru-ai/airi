import type { Conversation, ToolExecution, UserTurn } from './types'

import { describe, expect, expectTypeOf, it } from 'vitest'

import { chatMessagesToTurns, conversationToChatMessages } from './chat-completions'
import { conversationToV1Messages } from './v1-messages'

it('keeps application context below trusted system and developer instructions', () => {
  const conversation: Conversation = { turns: [
    { type: 'system', id: 'policy', authority: 'system', content: [{ type: 'text', text: 'Application policy' }] },
    { type: 'system', id: 'hint', authority: 'developer', content: [{ type: 'text', text: 'Application hint' }] },
    { type: 'system', id: 'external', authority: 'context', content: [{ type: 'text', text: 'External event data' }] },
    { type: 'user', id: 'input', content: [{ type: 'text', text: 'Hello' }] },
  ] }
  const snapshot = structuredClone(conversation)
  expect(conversationToChatMessages(conversation)).toEqual([
    { role: 'system', content: 'Application policy' },
    { role: 'developer', content: 'Application hint' },
    { role: 'user', content: 'External event data' },
    { role: 'user', content: 'Hello' },
  ])
  expect(conversation).toEqual(snapshot)
  expectTypeOf<UserTurn>().not.toHaveProperty('rounds')
})

// https://github.com/moeru-ai/airi/pull/2477
it('scopes imported rounds and tool invocations by the stored turn identity', () => {
  const history = [
    { role: 'assistant' as const, content: '', tool_calls: [{ type: 'function' as const, id: 'call', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool' as const, tool_call_id: 'call', content: 'result' },
  ]
  const [first] = chatMessagesToTurns(history, 'stored-first')
  const [second] = chatMessagesToTurns(history, 'stored-second')
  if (first.type !== 'assistant' || second.type !== 'assistant')
    throw new Error('Expected assistant turns')
  expect(first.rounds[0].id).not.toBe(second.rounds[0].id)
  expect(first.rounds[0].toolInvocations[0].id).not.toBe(second.rounds[0].toolInvocations[0].id)
  expect(first.rounds[0].modelCall).toBeUndefined()
  expect(first.runId).toBeUndefined()
})

// https://github.com/moeru-ai/airi/issues/3840
//
// ROOT CAUSE:
//
// If a turn stops before a tool returns, the round keeps a call without a result.
// projectRound sent that call without a tool message, and strict providers reject such a request.
//
// We fixed this by sending only the calls that have a result.
describe('unresolved tool calls (Issue #3840)', () => {
  const call = (id: string) => ({ type: 'function' as const, id, function: { name: 'lookup', arguments: '{}' } })
  const v1Call = (callId: string) => ({ type: 'tool-call', callId, name: 'lookup', arguments: '{}' })
  const next = { role: 'user' as const, content: 'Next' }
  const protocols = ['chat-completions', 'responses'] as const

  it('sends no assistant message for a round that holds only a pending call', () => {
    const conversation: Conversation = { turns: chatMessagesToTurns([
      { role: 'assistant', content: '', tool_calls: [call('pending')] },
      next,
    ]) }
    const before = structuredClone(conversation)

    expect(conversationToChatMessages(conversation)).toEqual([next])
    for (const protocol of protocols)
      expect(conversationToV1Messages(conversation, { protocol })).toEqual([next])

    expect(conversation).toEqual(before)
    expect(conversation.turns[0]).toMatchObject({ rounds: [{ toolInvocations: [{ callId: 'pending', execution: { status: 'pending' } }] }] })
  })

  it('keeps the text next to a pending call', () => {
    const conversation: Conversation = { turns: chatMessagesToTurns([
      { role: 'assistant', content: 'Let me look.', tool_calls: [call('pending')] },
      next,
    ]) }
    const expected = [{ role: 'assistant', content: 'Let me look.' }, next]

    expect(conversationToChatMessages(conversation)).toEqual(expected)
    for (const protocol of protocols)
      expect(conversationToV1Messages(conversation, { protocol })).toEqual(expected)
  })

  it.each<ToolExecution['status']>(['succeeded', 'failed'])('keeps a %s call and its result next to a pending call', (status) => {
    const conversation: Conversation = { turns: chatMessagesToTurns([
      { role: 'assistant', content: '', tool_calls: [call('settled'), call('pending')] },
      { role: 'tool', tool_call_id: 'settled', content: 'result' },
      next,
    ]) }
    const [turn] = conversation.turns
    if (turn.type !== 'assistant')
      throw new Error('Expected an assistant turn')
    Object.assign(turn.rounds[0].toolInvocations[0].execution, { status })

    expect(conversationToChatMessages(conversation)).toEqual([
      { role: 'assistant', content: '', tool_calls: [call('settled')] },
      { role: 'tool', tool_call_id: 'settled', content: 'result' },
      next,
    ])
    for (const protocol of protocols) {
      expect(conversationToV1Messages(conversation, { protocol })).toEqual([
        { role: 'assistant', content: [v1Call('settled')] },
        { role: 'user', content: [{ type: 'tool-result', callId: 'settled', output: 'result' }] },
        next,
      ])
    }
  })

  it('omits a cancelled call, which also has no result', () => {
    const conversation: Conversation = { turns: chatMessagesToTurns([
      { role: 'assistant', content: '', tool_calls: [call('cancelled')] },
      next,
    ]) }
    const [turn] = conversation.turns
    if (turn.type !== 'assistant')
      throw new Error('Expected an assistant turn')
    turn.rounds[0].toolInvocations[0].execution = { status: 'cancelled' }

    expect(conversationToChatMessages(conversation)).toEqual([next])
    for (const protocol of protocols)
      expect(conversationToV1Messages(conversation, { protocol })).toEqual([next])
  })
})
