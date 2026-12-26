import type { AssistantMessageContent, Message } from '@xsai/text'

import type { Conversation } from './types'

import { describe, expect, it } from 'vitest'

import { conversationToV1Messages } from './v1-messages'

// https://github.com/moeru-ai/airi/issues/3840
//
// ROOT CAUSE:
//
// If the scope matches, conversationToV1Messages replays the native messages of a round without projectRound.
// A native message also holds the call that has no result, so strict providers reject the request.
//
// We fixed this by removing the unresolved calls from the replayed copy.
describe.each(['chat-completions', 'responses'] as const)('native replay of unresolved tool calls over %s (Issue #3840)', (protocol) => {
  const call = (callId: string): AssistantMessageContent => ({ type: 'tool-call', callId, name: 'lookup', arguments: '{}' })
  const reasoning = (itemId: string): AssistantMessageContent => ({ type: 'reasoning', content: [], providerMetadata: { responses: { itemId } } })
  const result: Message = { role: 'user', content: [{ type: 'tool-result', callId: 'settled', output: 'result' }] }

  function replay(content: AssistantMessageContent[], results: Message[] = []) {
    const conversation: Conversation = { turns: [{
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'round',
        content: [],
        toolInvocations: content.flatMap(part => part.type === 'tool-call'
          ? [{
              id: `round/${part.callId}`,
              callId: part.callId,
              name: part.name,
              arguments: part.arguments,
              execution: part.callId === 'settled'
                ? { status: 'succeeded' as const, output: [{ type: 'text' as const, text: 'result' }] }
                : { status: 'pending' as const },
            }]
          : []),
        projectionIssues: [],
        continuation: { protocol, version: 2, scope: 'owner', data: [{ role: 'assistant', source: 'native', content }, ...results] },
      }],
    }] }
    const before = structuredClone(conversation)
    const messages = conversationToV1Messages(conversation, { protocol, scope: 'owner' })
    expect(conversation).toEqual(before)
    return messages
  }

  it('sends no assistant message when no text or settled call remains', () => {
    expect(replay([reasoning('r1'), call('pending')])).toEqual([])
    expect(replay([{ type: 'text', text: '' }, call('pending')])).toEqual([])
  })

  it('keeps native text and its reasoning', () => {
    const text: AssistantMessageContent = { type: 'text', text: 'Let me look.' }
    expect(replay([reasoning('r1'), text, call('pending')])).toEqual([
      { role: 'assistant', source: 'native', content: [reasoning('r1'), text] },
    ])
  })

  it('keeps a settled call that shares its reasoning with a pending call', () => {
    expect(replay([reasoning('r1'), call('pending'), call('settled')], [result])).toEqual([
      { role: 'assistant', source: 'native', content: [reasoning('r1'), call('settled')] },
      result,
    ])
  })

  // The Responses API rejects a reasoning item without the output item that follows it.
  it('drops the reasoning that produced only a pending call', () => {
    expect(replay([reasoning('r1'), call('pending'), reasoning('r2'), call('settled')], [result])).toEqual([
      { role: 'assistant', source: 'native', content: [reasoning('r2'), call('settled')] },
      result,
    ])
  })
})
