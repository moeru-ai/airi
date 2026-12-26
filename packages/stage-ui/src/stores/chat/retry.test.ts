import type { ChatHistoryItem } from '../../types/chat'

import { describe, expect, it } from 'vitest'

import { capturedReply } from '../fixtures/computer-use'
import { retrySource } from './retry'

const prompt: ChatHistoryItem = { role: 'user', content: 'Save this file' }
const error: ChatHistoryItem = { role: 'error', content: 'Connection lost' }

describe('retry source', () => {
  it('checks all messages that would be dropped, without blocking a later independent request', () => {
    const messages = [prompt, error, prompt, capturedReply(), prompt, error]
    expect(retrySource(messages, 1)).toBe('desktop-action')
    expect(retrySource(messages, 3)).toBe('desktop-action')
    expect(retrySource(messages, 5)).toBe(4)
  })

  it('keeps an action recorded only in a restored transcript', () => {
    const reply = { ...capturedReply(), slices: [], tool_results: [] }
    expect(retrySource([prompt, reply], 0)).toBe('desktop-action')
    const tool_calls = [{ id: 'call', type: 'function' as const, function: { name: 'computer_act', arguments: '{}' } }]
    const assistant = { role: 'assistant' as const, content: '', slices: [], tool_results: [] }
    expect(retrySource([prompt, { ...assistant, tool_calls }], 0)).toBe('desktop-action')
    expect(retrySource([prompt, { ...assistant, providerTranscript: [{ role: 'assistant', content: '', tool_calls }] }], 0)).toBe('desktop-action')
  })

  it.each(['computer_observe', 'computer_verify', 'search'])('allows retry after %s', (toolName) => {
    const messages: ChatHistoryItem[] = [
      prompt,
      {
        role: 'assistant',
        interrupted: true,
        content: 'computer_act',
        slices: [{ type: 'tool-call', toolCall: { toolName, toolCallId: 'call', toolCallType: 'function', args: '{}' } }],
        tool_results: [],
      },
      error,
    ]
    expect(retrySource(messages, 2)).toBe(0)
  })
})
