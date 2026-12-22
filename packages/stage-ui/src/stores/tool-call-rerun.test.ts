import type { ExecutableTool, Tool } from '@xsai/text'

import type { ChatAssistantMessage, ChatHistoryItem } from '../types/chat'

import { describe, expect, it, vi } from 'vitest'

import { canRerunToolCall, executeToolCallRerun, replaceToolCallResult } from './tool-call-rerun'

function assistantMessage(overrides: Partial<ChatAssistantMessage> = {}): ChatAssistantMessage {
  return {
    role: 'assistant',
    content: '',
    slices: [
      {
        type: 'tool-call',
        toolCall: {
          toolCallId: 'call-weather',
          toolCallType: 'function',
          toolName: 'weather',
          args: JSON.stringify({ location: 'Tokyo' }),
        },
      },
    ],
    tool_results: [],
    ...overrides,
  }
}

function tool(name: string, execute: ExecutableTool['execute']): ExecutableTool {
  return {
    name,
    description: `${name} description`,
    inputSchema: {
      schema: {
        type: 'object',
        properties: {},
      },
    },
    execute,
  }
}

describe('replaceToolCallResult', () => {
  it('updates portable history and invalidates native state after a local tool rerun', () => {
    // ROOT CAUSE:
    // A rerun updates UI tool results, but replaying the old native transcript
    // sends the previous result again. Editing a turn must invalidate native
    // state so its adapter renders the updated portable messages.
    const message = assistantMessage({ generationTranscript: {
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'round',
        content: [{ type: 'tool', invocationId: 'invocation' }],
        projectionIssues: [],
        toolInvocations: [{ id: 'invocation', callId: 'call-weather', name: 'weather', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: 'old weather' }] } }],
        continuation: { protocol: 'responses', scope: 'session', data: [{ type: 'function_call_output', call_id: 'call-weather', output: 'old weather' }] },
      }],
    } })
    const next = replaceToolCallResult(message, { id: 'call-weather', result: 'new weather' })
    expect(next.generationTranscript?.rounds[0].continuation).toBeUndefined()
    expect(next.generationTranscript?.rounds[0].toolInvocations[0].execution).toEqual({ status: 'succeeded', output: [{ type: 'text', text: 'new weather' }] })
    expect(message.generationTranscript?.rounds[0].continuation).toBeDefined()
  })

  // https://github.com/moeru-ai/airi/pull/2477
  it('updates only the selected invocation when rounds reuse a call id (PR #2477)', () => {
    // ROOT CAUSE:
    // Provider call ids can repeat across rounds. Matching every call id replaced
    // unrelated executions. AIRI invocation ids identify the selected execution.
    const message = assistantMessage({ generationTranscript: {
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [0, 1, 2].map(index => ({
        id: `round-${index}`,
        content: [],
        projectionIssues: [],
        toolInvocations: [{ id: `invocation-${index}`, callId: 'call-weather', name: 'weather', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: `old-${index}` }] } }],
        continuation: { protocol: 'responses', scope: 'session', data: [] },
      })),
    }, tool_results: [0, 1, 2].map(index => ({ id: 'call-weather', result: `old-${index}` })) })
    const next = replaceToolCallResult(message, { id: 'call-weather', result: 'new' }, 'invocation-1')
    expect(next.generationTranscript?.rounds.map(round => round.toolInvocations[0].execution)).toEqual([
      { status: 'succeeded', output: [{ type: 'text', text: 'old-0' }] },
      { status: 'succeeded', output: [{ type: 'text', text: 'new' }] },
      { status: 'succeeded', output: [{ type: 'text', text: 'old-2' }] },
    ])
    expect(next.generationTranscript?.rounds.map(round => round.continuation !== undefined)).toEqual([true, false, false])
    expect(next.tool_results.map(result => result.result)).toEqual(['old-0', 'new', 'old-2'])
    expect(() => replaceToolCallResult(message, { id: 'call-weather', result: 'new' })).toThrow('ambiguous')
  })

  // https://github.com/moeru-ai/airi/pull/2477
  it('validates the selected invocation before executing a repeated call (PR #2477)', async () => {
    const message = assistantMessage({ generationTranscript: {
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [0, 1].map(index => ({
        id: `round-${index}`,
        content: [],
        projectionIssues: [],
        toolInvocations: [{ id: `invocation-${index}`, callId: 'call-weather', name: 'weather', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: `old-${index}` }] } }],
      })),
    } })
    const execute = vi.fn().mockResolvedValue('updated')
    const resolveTools = vi.fn().mockResolvedValue([tool('weather', execute)])
    const payload = { index: 0, toolCallId: 'call-weather', toolName: 'weather', args: '{}' }
    await expect(executeToolCallRerun({ messages: [message], payload, resolveTools })).rejects.toThrow('ambiguous')
    expect(resolveTools).not.toHaveBeenCalled()
    await expect(executeToolCallRerun({ messages: [message], payload: { ...payload, invocationId: 'missing' }, resolveTools })).rejects.toThrow('missing')
    expect(execute).not.toHaveBeenCalled()
    const next = await executeToolCallRerun({ messages: [message], payload: { ...payload, invocationId: 'invocation-1' }, resolveTools })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(next[0]).toMatchObject({ generationTranscript: { rounds: [
      { toolInvocations: [{ execution: { output: [{ type: 'text', text: 'old-0' }] } }] },
      { toolInvocations: [{ execution: { output: [{ type: 'text', text: 'updated' }] } }] },
    ] } })
  })

  it('replaces stored tool_results by id', () => {
    const message = assistantMessage({
      content: 'assistant content',
      tool_results: [
        { id: 'call-weather', result: 'old weather' },
        { id: 'call-news', result: 'news' },
      ],
    })

    const next = replaceToolCallResult(message, {
      id: 'call-weather',
      result: 'new weather',
    })

    expect(next).not.toBe(message)
    expect(next.content).toBe('assistant content')
    expect(next.tool_results).toEqual([
      { id: 'call-weather', result: 'new weather' },
      { id: 'call-news', result: 'news' },
    ])
  })

  it('replaces matching inline tool-call-result slice', () => {
    const message = assistantMessage({
      slices: [
        {
          type: 'tool-call',
          toolCall: {
            toolCallId: 'call-weather',
            toolCallType: 'function',
            toolName: 'weather',
            args: JSON.stringify({ location: 'Tokyo' }),
          },
        },
        {
          type: 'tool-call-result',
          id: 'call-weather',
          result: 'old weather',
        },
      ],
    })

    const next = replaceToolCallResult(message, {
      id: 'call-weather',
      isError: true,
      result: 'new error',
    })

    expect(next.slices).toEqual([
      message.slices[0],
      {
        type: 'tool-call-result',
        id: 'call-weather',
        isError: true,
        result: 'new error',
      },
    ])
    expect(next.tool_results).toEqual([
      {
        id: 'call-weather',
        isError: true,
        result: 'new error',
      },
    ])
  })

  it('replaces the matching tool message in the provider transcript', () => {
    const message = assistantMessage({
      providerTranscript: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-weather',
              type: 'function',
              function: { name: 'weather', arguments: '{}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call-weather',
          content: 'old weather',
        },
        {
          role: 'assistant',
          content: 'The old result was returned.',
        },
      ],
    })

    const next = replaceToolCallResult(message, {
      id: 'call-weather',
      result: 'new weather',
    })

    expect(next.providerTranscript?.[1]).toEqual({
      role: 'tool',
      tool_call_id: 'call-weather',
      content: 'new weather',
    })
  })
})

describe('executeToolCallRerun', () => {
  // ROOT CAUSE:
  // The rerun list omitted run-bound memory calls. History resolved no tool and overwrote their successful results with errors.
  // A shared memory tool list keeps their persona, origin, and approval binding within the original run.
  it.each(['builtIn_searchMemory', 'builtIn_explainMemory', 'builtIn_listMemory', 'builtIn_writeKnowledge', 'builtIn_rememberLesson', 'builtIn_shareMemory', 'builtIn_changeGeneralMemory'])('keeps %s bound to its originating run instead of offering a broken history rerun', (name) => {
    expect(canRerunToolCall(name)).toBe(false)
  })

  it.each(['computer_act', 'computer_observe', 'computer_verify'])('keeps the original %s evidence without resolving a rerun', async (toolName) => {
    const payload = { messageId: 'reply', toolName, toolCallId: 'call', args: '{}' }
    const message = assistantMessage({
      slices: [{ type: 'tool-call', toolCall: { ...payload, toolCallType: 'function' } }],
      tool_results: [{ id: 'call', result: 'unknown' }],
    })
    const resolveTools = vi.fn(async () => [tool(toolName, async () => 'repeated')])
    await expect(executeToolCallRerun({ messages: [{ ...message, id: 'reply' }], payload, resolveTools })).rejects.toThrow(/rerun/)
    expect(resolveTools).not.toHaveBeenCalled()
    expect(canRerunToolCall(toolName)).toBe(false)
    expect(canRerunToolCall('web_search')).toBe(true)
  })

  it('executes the matching tool and writes the result', async () => {
    const execute = vi.fn<ExecutableTool['execute']>(async () => 'clear skies')
    const targetMessage: ChatHistoryItem = {
      ...assistantMessage(),
      id: 'assistant-1',
    }
    const messages: ChatHistoryItem[] = [
      { role: 'user', content: 'weather?', id: 'user-1' },
      { role: 'error', content: 'previous runtime error', id: 'error-1' },
      targetMessage,
    ]

    const next = await executeToolCallRerun({
      messages,
      payload: {
        messageId: 'assistant-1',
        toolCallId: 'call-weather',
        toolName: 'weather',
        args: '{ "location": "Tokyo" }',
      },
      resolveTools: async () => [tool('weather', execute)],
    })

    expect(execute).toHaveBeenCalledWith({ location: 'Tokyo' }, {
      callId: 'call-weather',
      messages,
    })
    expect(next).not.toBe(messages)
    expect(next[2]).toMatchObject({
      tool_results: [
        {
          id: 'call-weather',
          result: 'clear skies',
        },
      ],
    })
  })

  it('writes an error result when the tool is unavailable', async () => {
    const messages: ChatHistoryItem[] = [
      {
        ...assistantMessage(),
        id: 'assistant-1',
      },
    ]

    const next = await executeToolCallRerun({
      messages,
      payload: {
        messageId: 'assistant-1',
        toolCallId: 'call-weather',
        toolName: 'weather',
        args: '{}',
      },
      resolveTools: async () => [],
    })

    expect(next[0]).toMatchObject({
      tool_results: [
        {
          id: 'call-weather',
          isError: true,
          result: 'Tool "weather" is not available for rerun in this runtime.',
        },
      ],
    })
  })

  it('writes an error result for invalid JSON args', async () => {
    const execute = vi.fn<ExecutableTool['execute']>(async () => 'unused')
    const resolveTools = vi.fn<() => Promise<Tool[]>>(async () => [tool('weather', execute)])
    const messages: ChatHistoryItem[] = [
      {
        ...assistantMessage(),
        id: 'assistant-1',
      },
    ]

    const next = await executeToolCallRerun({
      messages,
      payload: {
        messageId: 'assistant-1',
        toolCallId: 'call-weather',
        toolName: 'weather',
        args: '{ invalid',
      },
      resolveTools,
    })

    expect(resolveTools).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
    expect(next[0]).toMatchObject({
      tool_results: [
        {
          id: 'call-weather',
          isError: true,
        },
      ],
    })
    expect((next[0] as ChatAssistantMessage).tool_results[0]?.result).toContain('Invalid tool call arguments JSON:')
  })

  it('writes an error result when the tool throws', async () => {
    const messages: ChatHistoryItem[] = [
      {
        ...assistantMessage(),
        id: 'assistant-1',
      },
    ]

    const next = await executeToolCallRerun({
      messages,
      payload: {
        messageId: 'assistant-1',
        toolCallId: 'call-weather',
        toolName: 'weather',
        args: '',
      },
      resolveTools: async () => [tool('weather', async () => {
        throw new Error('network unavailable')
      })],
    })

    expect(next[0]).toMatchObject({
      tool_results: [
        {
          id: 'call-weather',
          isError: true,
          result: 'Tool call error for "weather": network unavailable',
        },
      ],
    })
  })
})
