import type { Conversation } from './types'

import { describe, expect, it } from 'vitest'

import { omitImages, OMITTED_IMAGE_TEXT } from './omit-images'

describe('omitImages', () => {
  it('replaces images in user turns and tool results, and leaves the source unchanged', () => {
    const conversation: Conversation = {
      turns: [
        { type: 'user', id: 'u1', content: [{ type: 'text', text: 'Look at this' }, { type: 'image', url: 'data:image/png;base64,AAAA' }] },
        {
          type: 'assistant',
          id: 'a1',
          status: 'completed',
          rounds: [{
            id: 'r1',
            content: [{ type: 'tool', invocationId: 'i1' }],
            toolInvocations: [
              { id: 'i1', callId: 'c1', name: 'observe', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: 'Screen:' }, { type: 'image', url: 'data:image/png;base64,BBBB' }] } },
              { id: 'i2', callId: 'c2', name: 'wait', arguments: '{}', execution: { status: 'pending' } },
            ],
            projectionIssues: [],
          }],
        },
        { type: 'system', id: 's1', authority: 'system', content: [{ type: 'text', text: 'Be kind.' }] },
      ],
    }
    const before = structuredClone(conversation)

    const result = omitImages(conversation)

    expect(JSON.stringify(result)).not.toContain('data:image')
    expect(result.turns[0]).toMatchObject({ content: [{ type: 'text', text: 'Look at this' }, { type: 'text', text: OMITTED_IMAGE_TEXT }] })
    const assistant = result.turns[1]
    expect(assistant?.type === 'assistant' && assistant.rounds[0]?.toolInvocations[0]?.execution).toEqual({
      status: 'succeeded',
      output: [{ type: 'text', text: 'Screen:' }, { type: 'text', text: OMITTED_IMAGE_TEXT }],
    })
    expect(assistant?.type === 'assistant' && assistant.rounds[0]?.toolInvocations[1]?.execution).toEqual({ status: 'pending' })
    expect(result.turns[2]).toBe(conversation.turns[2])
    expect(conversation).toEqual(before)
  })

  it('drops the native provider messages of a round only when they hold an image', () => {
    const round = (id: string, data: unknown[]) => ({ id, content: [], toolInvocations: [], projectionIssues: [], continuation: { protocol: 'chat-completions' as const, scope: 's', data } })
    const conversation = {
      turns: [{
        type: 'assistant' as const,
        id: 'a1',
        status: 'completed' as const,
        rounds: [
          round('with-image', [{ role: 'tool', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }] }]),
          round('text-only', [{ role: 'assistant', content: 'Done' }]),
        ],
      }],
    } as unknown as Conversation

    const [turn] = omitImages(conversation).turns
    expect(turn?.type === 'assistant' && turn.rounds.map(item => Boolean(item.continuation))).toEqual([false, true])
  })
})
