import type { Conversation } from '@proj-airi/core-agent'

import { describe, expect, it, vi } from 'vitest'

import { fitRequestSize, LEFT_OUT_IMAGE_TEXT } from './request-size-budget'

const bigImage = (tag: string) => `data:image/png;base64,${tag}${'A'.repeat(400 * 1024)}`
// A request carries either the native messages of a round or its own content, so the fake size counts one of them.
const measure = (conversation: Conversation) => JSON.stringify(conversation, (key, value) => key === 'continuation' ? undefined : value).length

function conversationWith(older: string, newer: string): Conversation {
  return {
    turns: [
      { type: 'user', id: 'u1', content: [{ type: 'text', text: 'Look' }, { type: 'image', url: older }] },
      {
        type: 'assistant',
        id: 'a1',
        status: 'completed',
        rounds: [{
          id: 'r1',
          content: [{ type: 'tool', invocationId: 'i1' }],
          toolInvocations: [{ id: 'i1', callId: 'c1', name: 'computer_observe', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: 'Screen' }, { type: 'image', url: newer }] } }],
          projectionIssues: [],
          continuation: { protocol: 'chat-completions', scope: 's', data: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: newer } }] }] },
        }],
      },
    ],
  }
}

describe('fitRequestSize', () => {
  it('returns a request that fits as it is, without encoding', async () => {
    const conversation = conversationWith('data:image/png;base64,AAAA', 'data:image/png;base64,BBBB')
    const encode = vi.fn()

    expect(await fitRequestSize(conversation, { maxBytes: 1024 * 1024, measure, encode })).toBe(conversation)
    expect(encode).not.toHaveBeenCalled()
  })

  it('encodes large images smaller and drops the native messages that hold the old image', async () => {
    const conversation = conversationWith(bigImage('old'), bigImage('new'))
    const encode = vi.fn(async (url: string) => `data:image/jpeg;base64,${url.slice(22, 25)}`)

    const fitted = await fitRequestSize(conversation, { maxBytes: 200 * 1024, measure, encode })

    expect(encode).toHaveBeenCalledTimes(2)
    expect(measure(fitted)).toBeLessThan(200 * 1024)
    const json = JSON.stringify(fitted)
    expect(json).not.toContain('data:image/png')
    expect(json).toContain('data:image/jpeg;base64,old')
    const assistant = fitted.turns[1]
    expect(assistant?.type === 'assistant' && assistant.rounds[0]?.continuation).toBeUndefined()
    // The source conversation and its stored images stay as they were.
    expect(JSON.stringify(conversation)).toContain('data:image/png')
  })

  it('leaves out the oldest images first when encoding is not enough', async () => {
    const conversation = conversationWith(bigImage('old'), bigImage('new'))
    const encode = vi.fn(async (url: string) => url)

    const fitted = await fitRequestSize(conversation, { maxBytes: 600 * 1024, measure, encode })

    const json = JSON.stringify(fitted)
    expect(json).toContain(LEFT_OUT_IMAGE_TEXT)
    expect(json).not.toContain(`base64,old`)
    expect(json).toContain(`base64,new`)
    expect(measure(fitted)).toBeLessThanOrEqual(600 * 1024)
  })

  it('sends a request whose text alone is too large without its images, and stops there', async () => {
    const conversation = conversationWith(bigImage('old'), bigImage('new'))

    const fitted = await fitRequestSize(conversation, { maxBytes: 10, measure, encode: async url => url })

    expect(JSON.stringify(fitted)).not.toContain('data:image')
  })
})
