import type { Message } from '@xsai/text'

import { expect, it } from 'vitest'

import { chatMessagesToTurns, conversationToChatMessages } from './chat-completions'
import { conversationToV1Messages } from './v1-messages'

// https://github.com/moeru-ai/airi/pull/2477
it('preserves v2 native provider extensions on matching scope and falls back for v0 continuations', () => {
  const native: Message[] = [{
    role: 'assistant',
    content: [
      { type: 'reasoning', content: [{ type: 'text', text: 'thought' }], providerMetadata: { chat: { reasoning_field: 'reasoning_content' } } },
      { type: 'tool-call', id: 'call', callId: 'call', name: 'lookup', arguments: '{}' },
    ],
  }]
  const v2Result = conversationToV1Messages({
    turns: [{
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'round',
        content: [{ type: 'text', text: 'portable' }],
        toolInvocations: [],
        projectionIssues: [],
        continuation: { protocol: 'chat-completions', version: 2, scope: 'owner', data: native },
      }],
    }],
  }, { protocol: 'chat-completions', supportsContentArray: true, scope: 'owner' })
  expect(v2Result).toEqual(native)

  // v0 continuation (missing `version: 2`) must NOT be replayed directly; falls back to portable projection.
  const v0Result = conversationToV1Messages({
    turns: [{
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'round',
        content: [{ type: 'text', text: 'portable fallback' }],
        toolInvocations: [],
        projectionIssues: [],
        continuation: { protocol: 'chat-completions', scope: 'owner', data: [{ role: 'assistant', content: 'legacy v0 payload' }] },
      }],
    }],
  }, { protocol: 'chat-completions', supportsContentArray: true, scope: 'owner' })
  expect(v0Result).toEqual([{ role: 'assistant', content: 'portable fallback' }])
})

// https://github.com/moeru-ai/airi/pull/2477#discussion_r4002541732
it('serializes portable assistant refusals in string-only mode (PR #2477)', () => {
  // ROOT CAUSE:
  //
  // Assistant refusal parts bypassed the content-array capability check.
  // Flatten text and refusals in order so a string-only retry can succeed.
  const content = [{ type: 'text' as const, text: 'Sorry. ' }, { type: 'refusal' as const, refusal: 'Cannot comply.' }]
  const conversation = { turns: chatMessagesToTurns([{ role: 'assistant', content }]) }
  const before = structuredClone(conversation)
  expect(conversationToChatMessages(conversation, false)).toEqual([{ role: 'assistant', content: 'Sorry. Cannot comply.' }])
  expect(conversationToChatMessages(conversation, true)).toEqual([{ role: 'assistant', content }])
  expect(conversation).toEqual(before)
})

// https://github.com/moeru-ai/airi/pull/2477#discussion_r4002541732
it('serializes native assistant refusals in string-only mode (PR #2477)', () => {
  // ROOT CAUSE:
  //
  // Native replay excluded refusal arrays from conversion even after auto-degrade.
  // Convert the request content while retaining stored parts.
  const native: Message[] = [{
    role: 'assistant',
    content: [{ type: 'text', text: 'Sorry. ' }, { type: 'refusal', refusal: 'Cannot comply.' }],
  }]
  const before = structuredClone(native)
  const conversation = {
    turns: [{
      type: 'assistant' as const,
      id: 'turn',
      status: 'completed' as const,
      rounds: [{
        id: 'round',
        content: [],
        toolInvocations: [],
        projectionIssues: [],
        continuation: { protocol: 'chat-completions' as const, version: 2 as const, scope: 'owner', data: native },
      }],
    }],
  }
  expect(conversationToV1Messages(conversation, { protocol: 'chat-completions', supportsContentArray: false, scope: 'owner' }))
    .toEqual([{ role: 'assistant', content: 'Sorry. Cannot comply.' }])
  expect(conversationToV1Messages(conversation, { protocol: 'chat-completions', supportsContentArray: true, scope: 'owner' }))
    .toEqual(native)
  expect(native).toEqual(before)
})
