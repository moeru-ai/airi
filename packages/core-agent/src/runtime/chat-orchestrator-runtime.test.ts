import type { GenerationProvider } from '@proj-airi/provider-inference'

import type { Conversation } from '../messages/types'
import type { ChatHistoryItem, ContextMessage, Message, StreamingAssistantMessage } from '../types/chat'
import type { StreamEvent, StreamOptions } from '../types/llm'
import type { ChatOrchestratorSessionPort } from './chat-orchestrator-runtime'

import { ContextUpdateStrategy } from '@proj-airi/server-shared/types'
import { chat } from '@xsai/text-chat'
import { responses } from '@xsai/text-responses'
import { describe, expect, it, vi } from 'vitest'

import { chatMessagesToTurns, conversationToChatMessages } from '../messages/chat-completions'
import { createChatOrchestratorRuntime } from './chat-orchestrator-runtime'
import { streamFrom } from './llm-service'

const provider: GenerationProvider = {
  generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.com/' }), config: { model, baseURL: 'https://example.com/' } }),
}

function createHarness(getActiveProvider = () => 'mock-provider') {
  const sessionMessages: Record<string, ChatHistoryItem[]> = {
    'session-1': [
      {
        role: 'system',
        content: 'system prompt',
        createdAt: new Date(2026, 3, 25, 18, 0).getTime(),
        id: 'system',
      },
    ],
  }
  const contextSnapshot: Record<string, ContextMessage[]> = {}
  const foregroundPatches: StreamingAssistantMessage[] = []
  const foregroundResets: StreamingAssistantMessage[] = []
  const lifecycleRecords: unknown[] = []
  const promptProjections: unknown[] = []
  const userAppended: unknown[] = []
  const assistantAppended: unknown[] = []
  const userTurns: unknown[] = []
  const assistantTurns: unknown[] = []
  const stateChanges: unknown[] = []
  const settled: unknown[] = []
  const telemetry = {
    chatActivationStarted: [] as unknown[],
    chatActivationSucceeded: [] as unknown[],
    chatActivationFailed: [] as unknown[],
    messageSendStarted: [] as unknown[],
    llmRequestStarted: [] as unknown[],
    llmFirstToken: [] as unknown[],
    assistantResponseRendered: [] as unknown[],
    llmGeneration: [] as unknown[],
    messageRound: [] as unknown[],
    messageRoundFailed: [] as unknown[],
  }
  const stream = vi.fn(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options?: StreamOptions) => {
    await options?.onStreamEvent?.({ type: 'text-delta', text: 'assistant reply' })
    await options?.onStreamEvent?.({ type: 'finish' })
  })
  const ids = ['stream-context', 'assistant-id', 'user-id', 'fallback-id']
  let nextId = 0
  let systemPromptSupplement: string | undefined
  let contextWindow = -1
  let nowValue = new Date(2026, 3, 25, 18, 47).getTime()
  let monotonicNowValues = [1000]
  let generation = 1
  let assistantResponseRenderedError: Error | undefined
  const commitUserMessage = vi.fn<ChatOrchestratorSessionPort['commitUserMessage']>(async (sessionId, message) => {
    sessionMessages[sessionId] ??= []
    const existing = sessionMessages[sessionId].some(item => item.id === message.id)
    if (!existing)
      sessionMessages[sessionId].push(message)
    return { status: existing ? 'existing' : 'inserted', messageId: message.id }
  })

  const runtime = createChatOrchestratorRuntime({
    session: {
      commitUserMessage,
      getSessionMessages: sessionId => sessionMessages[sessionId] ?? [],
      commitAssistantMessage: async (sessionId, message) => {
        sessionMessages[sessionId] ??= []
        sessionMessages[sessionId].push(message)
      },
      getSessionGeneration: () => generation,
    },
    context: {
      ingest: vi.fn(),
      snapshot: () => structuredClone(contextSnapshot),
    },
    foregroundStream: {
      patch: message => foregroundPatches.push(message),
      reset: () => foregroundResets.push({ role: 'assistant', content: '', slices: [], tool_results: [] }),
    },
    llm: {
      stream,
    },
    getActiveSessionId: () => 'session-1',
    getActiveProvider,
    getSystemPromptSupplement: () => systemPromptSupplement,
    getContextWindow: () => contextWindow,
    now: () => nowValue,
    monotonicNow: () => monotonicNowValues.shift() ?? 1000,
    createId: () => ids.shift() ?? `generated-${nextId++}`,
    onLifecycle: record => lifecycleRecords.push(record),
    onPromptProjection: payload => promptProjections.push(payload),
    onUserMessageAppended: event => userAppended.push(event),
    onAssistantMessageAppended: event => assistantAppended.push(event),
    onUserTurnReady: event => userTurns.push(event),
    onAssistantTurnReady: event => assistantTurns.push(event),
    onStateChange: state => stateChanges.push(state),
    onSendSettled: event => settled.push(event),
    onChatActivationStarted: event => telemetry.chatActivationStarted.push(event),
    onChatActivationSucceeded: event => telemetry.chatActivationSucceeded.push(event),
    onChatActivationFailed: event => telemetry.chatActivationFailed.push(event),
    onMessageSendStarted: event => telemetry.messageSendStarted.push(event),
    onLlmRequestStarted: event => telemetry.llmRequestStarted.push(event),
    onLlmFirstToken: event => telemetry.llmFirstToken.push(event),
    onAssistantResponseRendered: (event) => {
      if (assistantResponseRenderedError)
        throw assistantResponseRenderedError
      telemetry.assistantResponseRendered.push(event)
    },
    onLlmGeneration: event => telemetry.llmGeneration.push(event),
    onMessageRound: event => telemetry.messageRound.push(event),
    onMessageRoundFailed: event => telemetry.messageRoundFailed.push(event),
  })

  return {
    settled,
    commitUserMessage,
    assistantAppended,
    assistantResponseRenderedError: {
      set: (error: Error | undefined) => {
        assistantResponseRenderedError = error
      },
    },
    assistantTurns,
    contextSnapshot,
    contextWindow: {
      set: (next: number) => {
        contextWindow = next
      },
    },
    foregroundPatches,
    foregroundResets,
    generation: {
      set: (next: number) => {
        generation = next
      },
    },
    lifecycleRecords,
    now: {
      set: (next: number) => {
        nowValue = next
      },
    },
    monotonicNow: {
      set: (next: number[]) => {
        monotonicNowValues = [...next]
      },
    },
    promptProjections,
    runtime,
    sessionMessages,
    stateChanges,
    stream,
    systemPromptSupplement: {
      set: (next: string | undefined) => {
        systemPromptSupplement = next
      },
    },
    telemetry,
    userAppended,
    userTurns,
  }
}

describe('createChatOrchestratorRuntime', () => {
  // https://github.com/moeru-ai/airi/pull/3289#pullrequestreview-5731937285
  // ROOT CAUSE:
  // Message counts and rounded-down retention split turns and discarded recent replies in small windows.
  // Count user/assistant groups as turns and round 90 percent retention up.
  it.each([
    [0, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
    [-1, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]],
    [1, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
    [2, [1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]],
    [3, [1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3]],
    [5, [1, 2, 3, 4, 5, 5, 5, 5, 5, 5, 5, 5]],
    [10, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 9, 10]],
    [11, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 10]],
  ])('retains whole turns across twelve sends at limit %i (PR #3289)', async (limit, expected) => {
    const harness = createHarness()
    harness.contextWindow.set(limit)
    for (let index = 0; index < 12; index++)
      await harness.runtime.ingest(`input-${index}`, { model: 'gpt-test', chatProvider: provider })

    const requests = harness.stream.mock.calls.map(call => call[2].turns.filter(turn => turn.type !== 'system'))
    expect(requests.map(turns => turns.filter(turn => turn.type === 'user').length)).toEqual(expected)
    for (const [index, turns] of requests.entries()) {
      expect(turns.map(turn => turn.type)).toEqual([
        ...Array.from({ length: expected[index]! - 1 }, () => ['user', 'assistant']).flat(),
        'user',
      ])
      expect(JSON.stringify(turns.at(-1))).toContain(`input-${index}`)
    }
    expect(harness.sessionMessages['session-1']).toHaveLength(25)
  })

  // https://github.com/moeru-ai/airi/pull/3289#pullrequestreview-5731937285
  // ROOT CAUSE:
  // Deletions join messages with the same role. A message offset can split the resulting group.
  // Find whole user groups and keep their assistant and tool messages together.
  it.each(['user', 'assistant'] as const)('keeps consecutive %s messages together after deletion (PR #3289)', async (role) => {
    const harness = createHarness()
    harness.contextWindow.set(3)
    for (let index = 0; index < 4; index++)
      await harness.runtime.ingest(`input-${index}`, { model: 'gpt-test', chatProvider: provider })

    const messages = harness.sessionMessages['session-1']
    const deletedIndex = role === 'user' ? 4 : 5
    messages.splice(deletedIndex, 1)
    await harness.runtime.ingest('after deletion', { model: 'gpt-test', chatProvider: provider })

    const request = harness.stream.mock.calls[4]![2]
    const types = request.turns.map(turn => turn.type)
    expect(types).toEqual(role === 'user'
      ? ['system', 'user', 'user', 'assistant', 'user', 'assistant', 'user']
      : ['system', 'user', 'assistant', 'assistant', 'user', 'assistant', 'user'])
    expect(JSON.stringify(request)).toContain('input-1')
    expect(JSON.stringify(request)).not.toContain('input-0')
  })

  it('expands the cached boundary when deletion joins its user group to an earlier user message', async () => {
    const harness = createHarness()
    harness.contextWindow.set(10)
    for (let index = 0; index < 11; index++)
      await harness.runtime.ingest(`input-${index}`, { model: 'gpt-test', chatProvider: provider })

    const messages = harness.sessionMessages['session-1']
    const joinedUser = messages[3]!
    expect(harness.stream.mock.calls[10]![2].turns.map(turn => turn.id)).not.toContain(`${joinedUser.id}-0`)
    messages.splice(4, 1)
    await harness.runtime.ingest('after deletion', { model: 'gpt-test', chatProvider: provider })

    const turns = harness.stream.mock.calls[11]![2].turns
    expect(turns[1]?.id).toBe(`${joinedUser.id}-0`)
    expect(turns.slice(1, 4).map(turn => turn.type)).toEqual(['user', 'user', 'assistant'])
    expect(turns.filter(turn => turn.type === 'assistant')).toHaveLength(9)
    expect(JSON.stringify(turns)).not.toContain('input-0')
  })

  it('keeps consecutive current inputs in one turn after the last reply is deleted', async () => {
    const harness = createHarness()
    harness.contextWindow.set(2)
    await harness.runtime.ingest('first input', { model: 'gpt-test', chatProvider: provider })
    await harness.runtime.ingest('second input', { model: 'gpt-test', chatProvider: provider })
    harness.sessionMessages['session-1'].pop()
    await harness.runtime.ingest('third input', { model: 'gpt-test', chatProvider: provider })

    const turns = harness.stream.mock.calls[2]![2].turns
    expect(turns.map(turn => turn.type)).toEqual(['system', 'user', 'assistant', 'user', 'user'])
    expect(JSON.stringify(turns)).toContain('first input')
    expect(JSON.stringify(turns)).toContain('second input')
    expect(JSON.stringify(turns)).toContain('third input')
  })

  it('keeps the newest 90 percent of turns when a card context window is exceeded', async () => {
    const harness = createHarness()
    harness.contextWindow.set(10)
    for (let index = 0; index < 20; index++) {
      if (index % 2 === 0) {
        harness.sessionMessages['session-1'].push({ role: 'user', content: `history-${index}`, id: `history-${index}` })
      }
      else {
        harness.sessionMessages['session-1'].push({ role: 'assistant', content: `history-${index}`, id: `history-${index}`, slices: [], tool_results: [] })
      }
    }

    await harness.runtime.ingest('latest message', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    const turns = harness.stream.mock.calls[0]![2].turns
    expect(turns.filter(turn => turn.type !== 'system')).toHaveLength(17)
    expect(turns[0]?.type).toBe('system')
    expect(turns[1]?.type).toBe('user')
    expect(turns.at(-1)?.type).toBe('user')
    expect(JSON.stringify(turns)).toContain('latest message')
    expect(JSON.stringify(turns)).not.toContain('history-0')
  })

  it('holds the history prefix until the retained turns exceed the limit again', async () => {
    const harness = createHarness()
    harness.contextWindow.set(20)
    for (let index = 0; index < 40; index++) {
      harness.sessionMessages['session-1'].push(index % 2 === 0
        ? { role: 'user', content: `history-${index}`, id: `history-${index}` }
        : { role: 'assistant', content: `history-${index}`, id: `history-${index}`, slices: [], tool_results: [] })
    }
    const originalIds = harness.sessionMessages['session-1'].map(message => message.id)
    for (let index = 0; index < 4; index++)
      await harness.runtime.ingest(`new-${index}`, { model: 'gpt-test', chatProvider: provider })

    const requests = harness.stream.mock.calls.map(call => call[2].turns.filter(turn => turn.type !== 'system'))
    expect(requests.map(turns => turns.length)).toEqual([35, 37, 39, 35])
    expect(requests[0]?.[0]?.id).toBe('history-6-0')
    expect(requests[1]?.slice(0, 35)).toEqual(requests[0])
    expect(requests[2]?.slice(0, 35)).toEqual(requests[0])
    expect(requests[3]?.[0]?.id).toBe('history-12-0')
    expect(harness.sessionMessages['session-1'].slice(0, originalIds.length).map(message => message.id)).toEqual(originalIds)
  })

  it('skips assistant and tool messages at the cut and preserves complete later tool exchanges', async () => {
    const harness = createHarness()
    harness.contextWindow.set(2)
    harness.sessionMessages['session-1'].push(
      { role: 'user', content: 'old user', id: 'old-user' },
      { role: 'assistant', content: '', id: 'old-call', slices: [], tool_results: [], tool_calls: [{ id: 'old-tool', type: 'function', function: { name: 'weather', arguments: '{}' } }] },
      { role: 'tool', content: 'old result', tool_call_id: 'old-tool', id: 'old-result' },
      { role: 'user', content: 'kept user', id: 'kept-user' },
      {
        role: 'assistant',
        content: 'weather reply',
        id: 'kept-call',
        slices: [],
        tool_results: [],
        providerTranscript: [
          { role: 'assistant', content: '', tool_calls: [{ id: 'kept-tool', type: 'function', function: { name: 'weather', arguments: '{}' } }] },
          { role: 'tool', content: 'kept result', tool_call_id: 'kept-tool' },
          { role: 'assistant', content: 'weather reply' },
        ],
      },
    )
    await harness.runtime.ingest('latest', { model: 'gpt-test', chatProvider: provider })

    const request = harness.stream.mock.calls[0]![2]
    expect(request.turns[0]?.type).toBe('system')
    expect(request.turns[1]?.id).toBe('kept-user-0')
    expect(JSON.stringify(request)).not.toContain('old-tool')
    expect(JSON.stringify(request)).toContain('kept-tool')
    expect(JSON.stringify(request)).toContain('kept result')
  })

  it('sends only the system prompt and current input when the limit is zero', async () => {
    const harness = createHarness()
    harness.contextWindow.set(0)
    await harness.runtime.ingest('old input', { model: 'gpt-test', chatProvider: provider })
    await harness.runtime.ingest('current input', { model: 'gpt-test', chatProvider: provider })

    const request = harness.stream.mock.calls[1]![2]
    expect(request.turns.map(turn => turn.type)).toEqual(['system', 'user'])
    expect(JSON.stringify(request)).toContain('current input')
    expect(JSON.stringify(request)).not.toContain('old input')
  })

  it('isolates history cuts by session and resets them when the limit changes', async () => {
    const harness = createHarness()
    harness.contextWindow.set(2)
    for (let index = 0; index < 3; index++)
      await harness.runtime.ingest(`first-${index}`, { model: 'gpt-test', chatProvider: provider })
    await harness.runtime.ingest('second session', { model: 'gpt-test', chatProvider: provider }, 'session-2')
    expect(JSON.stringify(harness.stream.mock.calls[3]![2])).toContain('second session')
    expect(JSON.stringify(harness.stream.mock.calls[3]![2])).not.toContain('first-')

    harness.contextWindow.set(20)
    await harness.runtime.ingest('larger limit', { model: 'gpt-test', chatProvider: provider })
    expect(JSON.stringify(harness.stream.mock.calls[4]![2])).toContain('first-0')
    harness.contextWindow.set(-1)
    await harness.runtime.ingest('all history', { model: 'gpt-test', chatProvider: provider })
    expect(JSON.stringify(harness.stream.mock.calls[5]![2])).toContain('first-0')
  })

  it('recomputes the cut after the retained start is removed from history', async () => {
    const harness = createHarness()
    harness.contextWindow.set(2)
    for (let index = 0; index < 3; index++)
      await harness.runtime.ingest(`old-${index}`, { model: 'gpt-test', chatProvider: provider })
    harness.sessionMessages['session-1'] = [{ role: 'user', content: 'replacement', id: 'replacement' }]
    await harness.runtime.ingest('new input', { model: 'gpt-test', chatProvider: provider })
    expect(harness.stream.mock.calls[3]![2].turns[0]?.id).toBe('replacement-0')
  })

  it.each(['generation', 'cancellation'] as const)('resets the cut on session %s', async (reset) => {
    const harness = createHarness()
    harness.contextWindow.set(10)
    for (let index = 0; index < 11; index++)
      await harness.runtime.ingest(`old-${index}`, { model: 'gpt-test', chatProvider: provider })
    // Retain the anchor but shorten the conversation, as when history is edited or restored.
    harness.sessionMessages['session-1'] = harness.sessionMessages['session-1'].slice(0, 7)
    if (reset === 'generation')
      harness.generation.set(2)
    else
      harness.runtime.cancelPendingSends('session-1')
    await harness.runtime.ingest('after reset', { model: 'gpt-test', chatProvider: provider })
    expect(JSON.stringify(harness.stream.mock.calls[11]![2])).toContain('old-0')
  })

  // https://github.com/moeru-ai/airi/issues/2899
  // ROOT CAUSE:
  //
  // The marker parser can emit whitespace as a separate literal.
  // The speechOnly.trim() check discarded it before history, slices, and hooks received it.
  //
  // We keep every non-empty speech literal so delta boundaries do not remove whitespace.
  it.each([
    ['spaces', 'Hello world again'],
    ['paragraph breaks', 'First paragraph\n\nSecond paragraph'],
    ['indentation', 'Example:\n\t  code line\nDone'],
    ['leading and trailing spaces', '  Hello world  '],
  ])('preserves %s across stream delta boundaries (Issue #2899)', async (_name, text) => {
    for (const deltas of [[text], Array.from(text)]) {
      const harness = createHarness()
      const literals: string[] = []
      harness.runtime.hooks.onTokenLiteral(async (literal) => {
        literals.push(literal)
      })
      harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
        for (const delta of deltas)
          await options?.onStreamEvent?.({ type: 'text-delta', text: delta })
        await options?.onStreamEvent?.({ type: 'finish' })
      })

      await harness.runtime.ingest('return formatted text', {
        model: 'gpt-test',
        chatProvider: provider,
      })

      const saved = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
      expect(saved?.content).toBe(text)
      expect(saved?.role === 'assistant' && saved.slices.filter(slice => slice.type === 'text').map(slice => slice.text).join('')).toBe(text)
      expect(literals.join('')).toBe(text)
    }
  })

  it.each([
    ['reasoning and a marker', ['<think>analysis</think>', 'Visible reply<|ACT|>'], 'Visible reply', ['<|ACT|>']],
    ['reasoning only', ['<think>analysis</think>'], undefined, []],
    ['empty output', [''], undefined, []],
  ])('keeps %s separate from speech literals', async (_name, deltas, expected, expectedSpecials) => {
    const harness = createHarness()
    const literals: string[] = []
    const specials: string[] = []
    harness.runtime.hooks.onTokenLiteral(async (literal) => {
      literals.push(literal)
    })
    harness.runtime.hooks.onTokenSpecial(async (special) => {
      specials.push(special)
    })
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      for (const text of deltas)
        await options?.onStreamEvent?.({ type: 'text-delta', text })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('return reply', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    const saved = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
    expect(saved?.content).toBe(expected)
    expect(literals.join('')).toBe(expected ?? '')
    expect(specials).toEqual(expectedSpecials)
  })

  // https://github.com/moeru-ai/airi/pull/2911#discussion_r4238926356
  // ROOT CAUSE:
  //
  // A whitespace-only literal created a text slice before any visible speech arrived.
  // The completion path stored that slice as a blank reply.
  //
  // Buffering leading whitespace until visible speech arrives avoids blank speech slices and hooks.
  it.each([
    ['spaces', '        '],
    ['tabs', '\t\t\t\t\t\t\t\t'],
    ['line breaks', '\n\n\n\n\n\n\n\n'],
    ['mixed whitespace', ' \t\n \t\n  '],
    ['reasoning with a trailing newline', '<think>analysis</think>\n'],
    ['reasoning with trailing whitespace', '<think>analysis</think> \t\n'],
  ])('does not store a blank speech reply for %s (PR #2911)', async (_name, text) => {
    const reasoning = '<think>analysis</think>'
    const streamedDeltas = text.startsWith(reasoning)
      ? [reasoning, ...Array.from(text.slice(reasoning.length))]
      : Array.from(text)
    for (const deltas of [[text], streamedDeltas]) {
      const harness = createHarness()
      const literals: string[] = []
      harness.runtime.hooks.onTokenLiteral(async (literal) => {
        literals.push(literal)
      })
      harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
        for (const text of deltas)
          await options?.onStreamEvent?.({ type: 'text-delta', text })
        await options?.onStreamEvent?.({ type: 'finish' })
      })
      await harness.runtime.ingest('reply', { model: 'test', chatProvider: provider })
      expect(harness.sessionMessages['session-1'].filter(message => message.role === 'assistant')).toEqual([])
      expect(harness.assistantAppended).toEqual([])
      expect(literals).toEqual([])
    }
  })

  it('does not retain blank speech when the stream fails', async () => {
    const harness = createHarness()
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: '        ' })
      throw new Error('stream interrupted')
    })
    await expect(harness.runtime.ingest('reply', { model: 'test', chatProvider: provider })).rejects.toThrow('stream interrupted')
    expect(harness.sessionMessages['session-1'].filter(message => message.role === 'assistant')).toEqual([])
  })

  it.each(['tool', 'sticker', 'generated turn'])('retains %s output without blank speech slices', async (kind) => {
    const harness = createHarness()
    const literals: string[] = []
    const [generatedTurn] = chatMessagesToTurns([{ role: 'assistant', content: ' ' }])
    if (generatedTurn.type !== 'assistant')
      throw new Error('Expected assistant turn')
    harness.runtime.hooks.onTokenLiteral(async (literal) => {
      literals.push(literal)
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: '        ' })
      if (kind === 'tool') {
        await options?.onStreamEvent?.({ type: 'tool-call', toolCallId: 'call-weather', toolCallType: 'function', toolName: 'weather', args: '{}' })
        await options?.onStreamEvent?.({ type: 'tool-result', toolCallId: 'call-weather', result: 'sunny' })
      }
      else if (kind === 'sticker') {
        await options?.onStreamEvent?.({ type: 'text-delta', text: '<|STICKER heart|>' })
      }
      else {
        await options?.onGeneratedTurn?.(generatedTurn)
      }
      await options?.onStreamEvent?.({ type: 'finish' })
    })
    await harness.runtime.ingest('reply', { model: 'test', chatProvider: provider, stickers: [{ id: 'heart', description: 'A heart' }] })
    const saved = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
    expect(saved?.role).toBe('assistant')
    expect(saved?.content).toBe('')
    expect(saved?.role === 'assistant' && saved.slices.filter(slice => slice.type === 'text')).toEqual([])
    expect(literals).toEqual([])
    if (kind === 'tool') {
      expect(saved?.role === 'assistant' && saved.slices.some(slice => slice.type === 'tool-call')).toBe(true)
      expect(saved?.role === 'assistant' && saved.tool_results).toEqual([{ type: 'tool-call-result', id: 'call-weather', result: 'sunny' }])
    }
    else if (kind === 'sticker') {
      expect(saved?.role === 'assistant' && saved.slices).toEqual([{ type: 'sticker', stickerId: 'heart' }])
    }
    else {
      expect(saved?.role === 'assistant' && saved.generationTranscript).toEqual(generatedTurn)
    }
  })

  // ROOT CAUSE:
  //
  // The marker parser holds back the end of the text and handles text later than it receives it.
  // A tool call joined the reply at once, so it landed inside the sentence before it.
  //
  // We now flush the parser at each tool call first.
  it.each([
    ['the text settled before the call', true],
    ['the text and the call arrive together', false],
  ])('keeps the text before a tool call in front of it when %s', async (_name, settled) => {
    const harness = createHarness()
    const call = { type: 'tool-call', toolCallId: 'call-weather', toolCallType: 'function', toolName: 'weather', args: '{}' } as const
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      // xsAI does not wait for the handler of an event before it sends the next one.
      for (const text of ['查曼谷', '和上海', '未来三天的天气。'])
        void options?.onStreamEvent?.({ type: 'text-delta', text })
      if (settled)
        await new Promise(resolve => setTimeout(resolve, 20))
      void options?.onStreamEvent?.(call)
      void options?.onStreamEvent?.({ type: 'tool-result', toolCallId: 'call-weather', result: 'sunny' })
      void options?.onStreamEvent?.({ type: 'text-delta', text: '第 1/3 步完成。' })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('weather', { model: 'test', chatProvider: provider })

    const saved = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
    expect(saved?.role === 'assistant' && saved.slices).toEqual([
      { type: 'text', text: '查曼谷和上海未来三天的天气。' },
      { type: 'tool-call', toolCall: call },
      { type: 'text', text: '第 1/3 步完成。' },
    ])
  })

  // https://github.com/moeru-ai/airi/pull/3008#discussion_r4302605324
  // ROOT CAUSE:
  // Calls wait for preceding text hooks before they join the reply.
  // An error or cancellation can save the reply before those hooks finish.
  // The interrupted reply must retain received calls without waiting for the hooks.
  it.each([
    ['provider error', true],
    ['provider error', false],
    ['cancellation', true],
    ['cancellation', false],
  ] as const)('preserves calls after %s with prior visible text: %s (PR #3008)', async (failure, priorText) => {
    const harness = createHarness()
    const firstLiteral = Promise.withResolvers<void>()
    const blockedLiteral = Promise.withResolvers<void>()
    const releaseHook = Promise.withResolvers<void>()
    const receivedCalls = Promise.withResolvers<void>()
    const releaseProvider = Promise.withResolvers<void>()
    let literalCount = 0
    harness.runtime.hooks.onTokenLiteral(async () => {
      if (priorText && ++literalCount === 1) {
        firstLiteral.resolve()
        return
      }
      blockedLiteral.resolve()
      await releaseHook.promise
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      if (priorText) {
        await options?.onStreamEvent?.({ type: 'text-delta', text: 'Text that already reached the reply.' })
        await firstLiteral.promise
      }
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'Text that waits for a token hook.' })
      await blockedLiteral.promise
      for (const toolCallId of ['call-first', 'call-second'])
        await options?.onStreamEvent?.({ type: 'tool-call', toolCallId, toolCallType: 'function', toolName: 'weather', args: '{}' })
      receivedCalls.resolve()
      if (failure === 'provider error')
        throw new Error('Provider disconnected after delivering calls')
      await releaseProvider.promise
    })
    const request = harness.runtime.submit('weather', { model: 'test', chatProvider: provider, messageId: 'interrupted-turn' }, 'session-1')
    const done = request.done.catch(error => error)
    try {
      await receivedCalls.promise
      if (failure === 'cancellation')
        harness.runtime.cancelTurn({ sessionId: 'session-1', turnId: 'interrupted-turn' })
      const outcome = await done
      if (failure === 'provider error')
        expect(outcome).toBeInstanceOf(Error)

      const saved = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
      expect(saved).toMatchObject({ role: 'assistant', interrupted: true })
      expect(saved?.role === 'assistant' && saved.slices.filter(slice => slice.type === 'tool-call').map(slice => slice.toolCall.toolCallId)).toEqual(['call-first', 'call-second'])

      const snapshot = structuredClone(saved)
      const patchCount = harness.foregroundPatches.length
      releaseHook.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(saved).toEqual(snapshot)
      expect(harness.foregroundPatches).toHaveLength(patchCount)
    }
    finally {
      releaseHook.resolve()
      releaseProvider.resolve()
      await done
    }
  })

  it('admits a replacement turn when the cancelled provider ignores abort', async () => {
    const harness = createHarness()
    const held = Promise.withResolvers<void>()
    let late: StreamOptions['onStreamEvent']
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      late = options?.onStreamEvent
      await held.promise
    })
    const first = harness.runtime.submit('first', { model: 'first', chatProvider: provider, messageId: 'first' }, 'session-1')
    await expect.poll(() => harness.stream.mock.calls.length).toBe(1)
    harness.runtime.cancelTurn({ sessionId: 'session-1', turnId: 'first' })
    const next = harness.runtime.submit('next', { model: 'next', chatProvider: provider, messageId: 'next' }, 'session-1')
    try {
      await expect.poll(() => harness.stream.mock.calls.length).toBe(2)
      await next.done
      await late?.({ type: 'text-delta', text: 'obsolete provider output' })
      expect(harness.sessionMessages['session-1'].some(message => typeof message.content === 'string' && message.content.includes('obsolete'))).toBe(false)
    }
    finally {
      held.resolve()
      await Promise.all([first.done, next.done])
    }
  })

  it('cancels a named turn without stopping another session', async () => {
    const harness = createHarness()
    const signals = new Map<string, AbortSignal>()
    harness.stream.mockImplementation(async (model, _provider, _context, options) => {
      const signal = options?.abortSignal
      if (!signal)
        throw new Error('Missing request cancellation signal')
      signals.set(model, signal)
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    const first = harness.runtime.submit('one', { model: 'one', chatProvider: provider, messageId: 'turn-1' }, 'session-1')
    const other = harness.runtime.submit('two', { model: 'two', chatProvider: provider, messageId: 'turn-2' }, 'session-2')
    try {
      await expect.poll(() => signals.size).toBe(2)
      harness.runtime.cancelTurn({ sessionId: 'session-1', turnId: 'turn-1' })
      expect(signals.get('one')?.aborted).toBe(true)
      expect(signals.get('two')?.aborted).toBe(false)
    }
    finally {
      harness.runtime.cancelPendingSends()
      await Promise.all([first.done, other.done])
    }
  })

  it('commits a voice attachment once and preserves audio in the provider input', async () => {
    const harness = createHarness()
    const options = {
      model: 'gpt-test',
      chatProvider: provider,
      messageId: 'voice-message',
      attachments: [{ type: 'audio' as const, data: 'YXVkaW8=', mimeType: 'audio/wav' as const }],
    }
    const first = harness.runtime.submit('', options, 'session-1')
    expect((await first.accepted).messageId).toBe('voice-message')
    await first.done
    const retried = harness.runtime.submit('', options, 'session-1')
    expect((await retried.accepted).messageId).toBe('voice-message')
    await retried.done
    expect(harness.stream).toHaveBeenCalledTimes(1)
    const user = harness.stream.mock.calls[0][2].turns.find(turn => turn.type === 'user')
    expect(user?.content).toContainEqual({ type: 'audio', data: 'YXVkaW8=', format: 'wav' })
  })

  it('stores the transcript of a voice attachment for text-only projection', async () => {
    const harness = createHarness()
    const request = harness.runtime.submit('', {
      model: 'gpt-test',
      chatProvider: provider,
      messageId: 'spoken',
      attachments: [{ type: 'audio' as const, data: 'YXVkaW8=', mimeType: 'audio/wav' as const, transcript: 'hello there' }],
    }, 'session-1')
    await request.done

    const stored = harness.sessionMessages['session-1'].find(message => message.id === 'spoken')
    expect(stored).toMatchObject({ role: 'user', audioTranscripts: ['hello there'] })
  })

  it('acknowledges persistence before generation and reuses a retried message identity', async () => {
    const harness = createHarness()
    const generation = Promise.withResolvers<void>()
    harness.stream.mockImplementationOnce(async () => generation.promise)
    const request = harness.runtime.submit('voice message', { model: 'voice', chatProvider: provider, messageId: 'voice-1' }, 'session-1')
    expect(await request.accepted).toEqual({ sessionId: 'session-1', messageId: 'voice-1' })
    let done = false
    void request.done.then(() => {
      done = true
    })
    expect(done).toBe(false)
    generation.resolve()
    await request.done
    const retry = harness.runtime.submit('voice message', { model: 'voice', chatProvider: provider, messageId: 'voice-1' }, 'session-1')
    expect(await retry.accepted).toEqual({ sessionId: 'session-1', messageId: 'voice-1' })
    await retry.done
    expect(harness.sessionMessages['session-1'].filter(message => message.id === 'voice-1')).toHaveLength(1)
    expect(harness.stream).toHaveBeenCalledOnce()
  })

  // https://github.com/moeru-ai/airi/issues/2738
  it('runs separate sessions concurrently while preserving each session order', async () => {
    const harness = createHarness()
    const held = Promise.withResolvers<void>()
    const started: string[] = []
    harness.stream.mockImplementation(async (model) => {
      started.push(model)
      if (model === 'first')
        await held.promise
    })
    const first = harness.runtime.ingest('first', { model: 'first', chatProvider: provider }, 'session-1')
    const next = harness.runtime.ingest('next', { model: 'next', chatProvider: provider }, 'session-1')
    const other = harness.runtime.ingest('other', { model: 'other', chatProvider: provider }, 'session-2')
    try {
      await expect.poll(() => started).toContain('other')
      await other
      expect(started).toEqual(['first', 'other'])
      expect(harness.runtime.getSending()).toBe(true)
    }
    finally {
      held.resolve()
      await Promise.all([first, next, other])
    }
    expect(started).toEqual(['first', 'other', 'next'])
    expect(harness.runtime.getSending()).toBe(false)
  })

  // ROOT CAUSE:
  //
  // The marker parser buffered 24 literal characters plus its marker-safety tail.
  // Providers that emitted small, slow deltas therefore showed no visible text for several seconds.
  //
  // We fixed this by keeping only the marker-safety tail before the first foreground update.
  it('updates the foreground stream before a slow response reaches 24 characters', async () => {
    const harness = createHarness()
    let patchesBeforeFinish = 0

    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      for (const text of '1234567890')
        await options?.onStreamEvent?.({ type: 'text-delta', text })

      patchesBeforeFinish = harness.foregroundPatches.length
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('show a slow response', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(patchesBeforeFinish).toBeGreaterThan(1)
    expect(harness.foregroundPatches.some(message => message.content === '1234')).toBe(true)
  })

  // ROOT CAUSE:
  //
  // A transport failure cleared the foreground stream before the assistant
  // message was stored. Text that was already visible therefore disappeared.
  //
  // We preserve received output as an incomplete local assistant message. The
  // caller still receives the failure and can append its normal error item.
  it('stores visible assistant output when the stream fails', async () => {
    const harness = createHarness()
    const failedAt = new Date(2026, 3, 25, 18, 48).getTime()
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'partial reply' })
      harness.now.set(failedAt)
      throw new Error('stream interrupted')
    })

    await expect(harness.runtime.ingest('show partial output', {
      model: 'gpt-test',
      chatProvider: provider,
    })).rejects.toThrow('stream interrupted')

    expect(harness.sessionMessages['session-1']?.at(-1)).toMatchObject({
      role: 'assistant',
      interrupted: true,
      content: 'partial ',
      slices: [{ type: 'text', text: 'partial ' }],
      completedAt: failedAt,
    })
    expect(harness.assistantAppended).toHaveLength(0)
    expect(harness.foregroundResets).toHaveLength(1)
  })

  it('does not store a search-only status when the stream fails', async () => {
    const harness = createHarness()
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await options?.onStreamEvent?.({ type: 'search', id: 'search-1', status: 'searching' })
      throw new Error('search interrupted')
    })

    await expect(harness.runtime.ingest('search for this', {
      model: 'gpt-test',
      chatProvider: provider,
    })).rejects.toThrow('search interrupted')

    expect(harness.sessionMessages['session-1']?.filter(message => message.role === 'assistant')).toHaveLength(0)
    expect(harness.foregroundResets).toHaveLength(1)
  })

  // ROOT CAUSE:
  //
  // The rendered-response observer ran after the provider completed but before
  // history storage. If that observer threw, the complete reply was persisted
  // as interrupted and activation was reported as failed.
  it('keeps a completed response successful when its observer throws', async () => {
    const harness = createHarness()
    harness.assistantResponseRenderedError.set(new Error('analytics unavailable'))

    await expect(harness.runtime.ingest('hello', {
      model: 'gpt-test',
      chatProvider: provider,
    })).resolves.toBeUndefined()

    expect(harness.sessionMessages['session-1']?.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'assistant reply',
    })
    expect(harness.sessionMessages['session-1']?.at(-1)).not.toHaveProperty('interrupted')
    expect(harness.telemetry.chatActivationSucceeded).toHaveLength(1)
    expect(harness.telemetry.chatActivationFailed).toHaveLength(0)
  })

  it('stores tool names with the user message and omits them from provider messages', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('use a widget', {
      model: 'gpt-test',
      chatProvider: provider,
      toolReferences: [{ name: 'stage_widgets' }],
    })

    const storedUserMessage = harness.sessionMessages['session-1']?.find(message => message.role === 'user')
    const providerMessages = conversationToChatMessages(harness.stream.mock.calls[0]![2])
    const providerUserMessage = providerMessages.find(message => message.role === 'user')

    expect(storedUserMessage).toMatchObject({
      role: 'user',
      tools: [{ name: 'stage_widgets' }],
    })
    expect(providerUserMessage).not.toHaveProperty('tools')
  })

  // ROOT CAUSE:
  //
  // The composer encoded a reply as localized Markdown inside the user text.
  // The stored message therefore lost the relation to the replied message.
  //
  // We fixed this by storing the reply message id and projecting its text only
  // for the provider request.
  it('stores a native reply relation without changing the user text', async () => {
    const harness = createHarness()
    harness.sessionMessages['session-1']?.push({
      role: 'assistant',
      content: 'Earlier answer',
      slices: [{ type: 'text', text: 'Earlier answer' }],
      tool_results: [],
      id: 'assistant-earlier',
    })

    await harness.runtime.ingest('My follow-up', {
      model: 'gpt-test',
      chatProvider: provider,
      replyToMessageId: 'assistant-earlier',
    })

    const storedUserMessage = harness.sessionMessages['session-1']?.find(message => message.id === 'user-id')
    const providerMessages = conversationToChatMessages(harness.stream.mock.calls[0]![2])
    const providerUserMessage = providerMessages?.at(-1)

    expect(storedUserMessage).toMatchObject({
      role: 'user',
      content: 'My follow-up',
      replyToMessageId: 'assistant-earlier',
    })
    expect(providerUserMessage).toMatchObject({
      role: 'user',
      content: '[2026-04-25 18:47] [Replying to: Earlier answer]\nMy follow-up',
    })
    expect(providerUserMessage).not.toHaveProperty('replyToMessageId')
  })

  it('limits repeated reply text in the provider prompt', async () => {
    const harness = createHarness()
    harness.sessionMessages['session-1']?.push({
      role: 'assistant',
      content: 'a'.repeat(600),
      slices: [{ type: 'text', text: 'a'.repeat(600) }],
      tool_results: [],
      id: 'assistant-long-reply',
    })

    await harness.runtime.ingest('My follow-up', {
      model: 'gpt-test',
      chatProvider: provider,
      replyToMessageId: 'assistant-long-reply',
    })

    const providerMessages = conversationToChatMessages(harness.stream.mock.calls[0]![2])
    const providerUserMessage = providerMessages?.at(-1)

    expect(providerUserMessage).toMatchObject({
      role: 'user',
      content: `[2026-04-25 18:47] [Replying to: ${'a'.repeat(479)}…]\nMy follow-up`,
    })
  })

  // ROOT CAUSE:
  //
  // xsAI kept the assistant tool call and tool result in its private message copy.
  // AIRI stored only UI slices, then removed those slices from the next provider request.
  //
  // We fixed this by storing the provider generated turn on the finalized UI message.
  // The next request expands that generated turn back into chronological provider messages.
  it('includes completed tool rounds in the next provider request', async () => {
    const harness = createHarness()

    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      await options?.onStreamEvent?.({
        type: 'tool-call',
        toolCallId: 'call-weather',
        toolName: 'weather',
        args: '{}',
      } as StreamEvent)
      await options?.onStreamEvent?.({
        type: 'tool-result',
        toolCallId: 'call-weather',
        result: 'sunny',
      } as StreamEvent)
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'The weather is sunny.' })

      const [turn] = chatMessagesToTurns([
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-weather',
              type: 'function',
              function: {
                name: 'weather',
                arguments: '{}',
              },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call-weather',
          content: 'sunny',
        },
        {
          role: 'assistant',
          content: 'The weather is sunny.',
        },
      ])
      if (turn.type !== 'assistant')
        throw new Error('Expected assistant turn')
      await options?.onGeneratedTurn?.(turn)
    })

    await harness.runtime.ingest('What is the weather?', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    await harness.runtime.ingest('Can you repeat that?', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    const messages = conversationToChatMessages(harness.stream.mock.calls[1][2])

    expect(messages?.map(message => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ])
    expect(messages?.[2]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        {
          id: 'call-weather',
          type: 'function',
          function: {
            name: 'weather',
            arguments: '{}',
          },
        },
      ],
    })
    expect(messages?.[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call-weather',
      content: 'sunny',
    })
    expect(messages?.[4]).toEqual({
      role: 'assistant',
      content: 'The weather is sunny.',
    })
  })

  it('keeps hook order and appends context prompt to the latest user message', async () => {
    const harness = createHarness()
    harness.contextSnapshot['system:weather'] = [
      {
        id: 'weather',
        contextId: 'system:weather',
        strategy: ContextUpdateStrategy.ReplaceSelf,
        text: 'sunny',
        createdAt: 1,
      },
    ]
    const hookOrder: string[] = []
    let composedMessages: Message[] = []

    harness.runtime.hooks.onBeforeMessageComposed(async () => {
      hookOrder.push('before-compose')
    })
    harness.runtime.hooks.onAfterMessageComposed(async () => {
      hookOrder.push('after-compose')
    })
    harness.runtime.hooks.onBeforeSend(async () => {
      hookOrder.push('before-send')
    })
    harness.runtime.hooks.onTokenLiteral(async () => {
      hookOrder.push('token-literal')
    })
    harness.runtime.hooks.onStreamEnd(async () => {
      hookOrder.push('stream-end')
    })
    harness.runtime.hooks.onAssistantResponseEnd(async () => {
      hookOrder.push('assistant-end')
    })
    harness.runtime.hooks.onAfterSend(async () => {
      hookOrder.push('after-send')
    })
    harness.runtime.hooks.onAssistantMessage(async () => {
      hookOrder.push('assistant-message')
    })
    harness.runtime.hooks.onChatTurnComplete(async () => {
      hookOrder.push('turn-complete')
    })
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      composedMessages = conversationToChatMessages(messages)
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'hello' })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('hello from user', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(hookOrder).toEqual([
      'before-compose',
      'after-compose',
      'before-send',
      'token-literal',
      'stream-end',
      'assistant-end',
      'after-send',
      'assistant-message',
      'turn-complete',
    ])
    expect(composedMessages).toHaveLength(2)
    expect(composedMessages[0]).toMatchObject({ role: 'system', content: 'system prompt' })
    expect(composedMessages[1]).toMatchObject({ role: 'user' })
    expect(composedMessages[1]?.content).toBe('[2026-04-25 18:47] hello from user\n[Context]\n- system:weather: sunny')
    expect(harness.lifecycleRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'before-compose' }),
      expect.objectContaining({ phase: 'prompt-context-built' }),
      expect.objectContaining({ phase: 'after-compose' }),
    ]))
    expect(harness.promptProjections).toHaveLength(1)
  })

  // ROOT CAUSE:
  //
  // Speech-muted consumers dispatch plugin CALL markers without a TTS
  // session. If the hook context has no turn id, a locally unhandled call
  // cannot be correlated and relayed to another Electron renderer.
  it('preserves the round turn id on special-token hooks', async () => {
    const harness = createHarness()
    let specialTurnId = ''

    harness.runtime.hooks.onTokenSpecial(async (_special, context) => {
      specialTurnId = context.turnId
    })
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: '<|CALL ["plugin.action"]|>' })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('trigger special', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(specialTurnId).toBe('user-id')
    expect(harness.telemetry.messageSendStarted).toEqual([
      expect.objectContaining({ roundId: specialTurnId }),
    ])
  })

  it('keeps timestamp prefixes stable for legacy user messages without createdAt', async () => {
    const harness = createHarness()
    const legacyUserMessage: ChatHistoryItem = {
      role: 'user' as const,
      content: 'legacy prompt',
      id: 'legacy-user',
    }
    harness.sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      legacyUserMessage,
    ]
    const firstMessages: Message[][] = []
    const secondMessages: Message[][] = []

    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      firstMessages.push(conversationToChatMessages(messages))
      await options?.onStreamEvent?.({ type: 'finish' })
    })
    harness.now.set(new Date(2026, 3, 25, 18, 47).getTime())

    await harness.runtime.ingest('first send', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      secondMessages.push(conversationToChatMessages(messages))
      await options?.onStreamEvent?.({ type: 'finish' })
    })
    harness.now.set(new Date(2026, 3, 25, 19, 12).getTime())

    await harness.runtime.ingest('second send', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(firstMessages[0]?.[1]?.content).toBe('[2026-04-25 18:47] legacy prompt')
    expect(secondMessages[0]?.[1]?.content).toBe('[2026-04-25 18:47] legacy prompt')
    expect(legacyUserMessage.createdAt).toBe(new Date(2026, 3, 25, 18, 47).getTime())
  })

  it('appends system prompt supplement to the provider system message', async () => {
    const harness = createHarness()
    let composedMessages: Message[] = []
    harness.systemPromptSupplement.set('Plugin toolset guidance.')
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      composedMessages = conversationToChatMessages(messages)
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'hello' })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('hello from user', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(composedMessages[0]).toMatchObject({
      role: 'system',
      content: 'system prompt\n\nPlugin toolset guidance.',
    })
  })

  it('appends the request supplement to the system prompt of each resolved step', async () => {
    const harness = createHarness()
    harness.systemPromptSupplement.set('Plugin toolset guidance.')
    let resolvedPrompt: string | undefined
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      resolvedPrompt = (await options?.resolveStep?.())?.systemPrompt
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('hello from user', {
      model: 'gpt-test',
      chatProvider: provider,
      resolveStep: async () => ({ model: 'edited-model', chatProvider: provider, providerId: 'mock-provider', systemPrompt: 'edited prompt' }),
    })

    expect(resolvedPrompt).toBe('edited prompt\n\nPlugin toolset guidance.')
  })

  it('creates a system message when only a system prompt supplement is available', async () => {
    const harness = createHarness()
    let composedMessages: Message[] = []
    harness.sessionMessages['session-1'] = []
    harness.systemPromptSupplement.set('Plugin toolset guidance.')
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      composedMessages = conversationToChatMessages(messages)
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'hello' })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('hello from user', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(composedMessages[0]).toMatchObject({
      role: 'system',
      content: 'Plugin toolset guidance.',
    })
    expect(composedMessages[1]).toMatchObject({ role: 'user' })
  })

  it('emits telemetry milestones for a successful voice-backed message round', async () => {
    const harness = createHarness()
    harness.monotonicNow.set([100, 150, 250, 400, 460])
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'assistant reply' })
      await options?.onStreamEvent?.({ type: 'finish' })
      await options?.onUsage?.({
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        source: 'reported',
      })
    })

    await harness.runtime.ingest('hello from voice', {
      model: 'gpt-test',
      chatProvider: provider,
      input: {
        type: 'input:text:voice',
        data: {
          transcription: 'hello from voice',
        },
      },
    })

    expect(harness.telemetry.messageSendStarted).toEqual([{
      conversationId: 'session-1',
      roundId: 'user-id',
      source: 'voice',
      model: 'gpt-test',
      turnIndex: 1,
    }])
    expect(harness.telemetry.llmRequestStarted).toEqual([{
      conversationId: 'session-1',
      roundId: 'user-id',
      model: 'gpt-test',
      provider: 'mock-provider',
      hasVoice: true,
      turnIndex: 1,
    }])
    expect(harness.telemetry.llmFirstToken).toEqual([{
      conversationId: 'session-1',
      roundId: 'user-id',
      model: 'gpt-test',
      ttfbMs: 100,
      turnIndex: 1,
    }])
    expect(harness.telemetry.assistantResponseRendered).toEqual([{
      conversationId: 'session-1',
      roundId: 'user-id',
      model: 'gpt-test',
      latencyMs: 250,
      turnIndex: 1,
    }])
    expect(harness.telemetry.llmGeneration).toEqual([{
      conversationId: 'session-1',
      roundId: 'user-id',
      model: 'gpt-test',
      provider: 'mock-provider',
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      usageSource: 'reported',
      turnIndex: 1,
    }])
    expect(harness.telemetry.messageRound).toEqual([{
      conversationId: 'session-1',
      roundId: 'user-id',
      durationMs: 360,
      hasVoice: true,
      inputMode: 'voice_plugin',
      inputTokens: 12,
      model: 'gpt-test',
      outputTokens: 8,
      provider: 'mock-provider',
      totalTokens: 20,
      turnIndex: 1,
      usageSource: 'reported',
    }])
    expect(harness.telemetry.chatActivationStarted).toEqual([{
      conversationId: 'session-1',
      model: 'gpt-test',
      provider: 'mock-provider',
      roundId: 'user-id',
      source: 'voice',
      turnIndex: 1,
    }])
    expect(harness.telemetry.chatActivationSucceeded).toEqual([{
      conversationId: 'session-1',
      durationMs: 360,
      model: 'gpt-test',
      provider: 'mock-provider',
      roundId: 'user-id',
      source: 'voice',
      turnIndex: 1,
    }])
    expect(harness.telemetry.chatActivationFailed).toEqual([])
  })

  // Review: https://github.com/moeru-ai/airi/pull/2325
  it('pr #2325 treats input:text metadata as text telemetry', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('hello from text input', {
      model: 'gpt-test',
      chatProvider: provider,
      input: {
        type: 'input:text',
        data: {
          text: 'hello from text input',
        },
      },
    })

    expect(harness.telemetry.messageSendStarted).toEqual([
      expect.objectContaining({ source: 'text' }),
    ])
    expect(harness.telemetry.llmRequestStarted).toEqual([
      expect.objectContaining({ hasVoice: false }),
    ])
    expect(harness.telemetry.messageRound).toEqual([
      expect.objectContaining({ hasVoice: false }),
    ])
    expect(harness.userAppended).toEqual([
      expect.objectContaining({ source: 'text' }),
    ])
  })

  // ROOT CAUSE:
  //
  // Activation callbacks were emitted for every chat round, so production
  // `chat_activation_*` volume tracked message traffic instead of the first
  // successful assistant response in a conversation.
  it('emits activation milestones only until the conversation gets its first assistant response', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('first turn', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    await harness.runtime.ingest('second turn', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(harness.telemetry.chatActivationStarted).toHaveLength(1)
    expect(harness.telemetry.chatActivationSucceeded).toHaveLength(1)
    expect(harness.telemetry.chatActivationFailed).toHaveLength(0)
    expect(harness.telemetry.messageSendStarted).toHaveLength(2)
    expect(harness.telemetry.messageRound).toHaveLength(2)
  })

  // ROOT CAUSE:
  //
  // Preserving partial output created an assistant history item, so the next
  // send looked like a later turn even though activation had never succeeded.
  // Interrupted output is now marked separately from a completed assistant.
  it('keeps activation eligible after the first response is interrupted', async () => {
    const harness = createHarness()
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'partial reply' })
      throw new Error('stream interrupted')
    })

    await expect(harness.runtime.ingest('first turn fails', {
      model: 'gpt-test',
      chatProvider: provider,
    })).rejects.toThrow('stream interrupted')
    await harness.runtime.ingest('second turn succeeds', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(harness.telemetry.chatActivationStarted).toHaveLength(2)
    expect(harness.telemetry.chatActivationFailed).toHaveLength(1)
    expect(harness.telemetry.chatActivationSucceeded).toHaveLength(1)
  })

  it('emits chat activation failure telemetry without raw provider messages', async () => {
    const harness = createHarness()
    harness.stream.mockRejectedValueOnce(new Error('provider rejected with sensitive details'))

    await expect(harness.runtime.ingest('hello', {
      model: 'gpt-test',
      chatProvider: provider,
    })).rejects.toThrow('provider rejected')
    expect(harness.settled).toEqual([{ sessionId: 'session-1', turnId: 'user-id', status: 'failed' }])

    expect(harness.telemetry.chatActivationStarted).toEqual([{
      conversationId: 'session-1',
      model: 'gpt-test',
      provider: 'mock-provider',
      roundId: 'user-id',
      source: 'text',
      turnIndex: 1,
    }])
    expect(harness.telemetry.chatActivationSucceeded).toEqual([])
    expect(harness.telemetry.chatActivationFailed).toEqual([{
      conversationId: 'session-1',
      errorCode: 'llm_response_failed',
      failureStage: 'llm_response',
      model: 'gpt-test',
      provider: 'mock-provider',
      roundId: 'user-id',
      source: 'text',
      turnIndex: 1,
    }])
    expect(harness.telemetry.messageRoundFailed).toEqual([{
      conversationId: 'session-1',
      errorCode: 'llm_response_failed',
      failureStage: 'llm_response',
      inputMode: 'text_input',
      model: 'gpt-test',
      provider: 'mock-provider',
      roundId: 'user-id',
      source: 'text',
      turnIndex: 1,
    }])
  })

  it('marks explicit voice_call inputMode as voice telemetry without plugin input metadata', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('hello from voice call', {
      model: 'gpt-test',
      chatProvider: provider,
      inputMode: 'voice_call',
    })

    expect(harness.telemetry.messageRound).toEqual([expect.objectContaining({
      hasVoice: true,
      inputMode: 'voice_call',
    })])
  })

  it('emits a round failure for later turns without repeating activation failure', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('first turn succeeds', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    harness.stream.mockRejectedValueOnce(new Error('later turn rejected'))

    await expect(harness.runtime.ingest('second turn fails', {
      model: 'gpt-test',
      chatProvider: provider,
    })).rejects.toThrow('later turn rejected')

    expect(harness.telemetry.chatActivationFailed).toEqual([])
    expect(harness.telemetry.messageRoundFailed).toEqual([
      expect.objectContaining({
        conversationId: 'session-1',
        errorCode: 'llm_response_failed',
        failureStage: 'llm_response',
        roundId: expect.any(String),
        turnIndex: 2,
      }),
    ])
  })

  // https://github.com/moeru-ai/airi/pull/2477#discussion_r4000149090
  // ROOT CAUSE:
  //
  // The queue retained the provider client but read the active provider ID at execution time.
  // A settings change could pair that client with another provider scope. Capture both at enqueue.
  it('keeps the provider identity captured before a queued send starts (PR #2477)', async () => {
    let providerId = 'original'
    const harness = createHarness(() => providerId)
    let release: (() => void) | undefined
    harness.stream.mockImplementationOnce(() => new Promise<void>((resolve) => {
      release = resolve
    }))
    const first = harness.runtime.ingest('first', { model: 'same', chatProvider: provider })
    await vi.waitFor(() => expect(harness.stream).toHaveBeenCalledTimes(1))
    const second = harness.runtime.ingest('second', { model: 'same', chatProvider: provider })
    providerId = 'changed'
    release?.()
    await Promise.all([first, second])
    expect(harness.stream.mock.calls[1][3]?.providerId).toBe('original')
  })

  it('rejects cancelled queued sends before they start', async () => {
    const harness = createHarness()
    let releaseFirstSend: (() => void) | undefined
    harness.stream.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })

    const firstSend = harness.runtime.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const secondSend = harness.runtime.ingest('cancel me', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    await vi.waitFor(() => {
      expect(harness.stream).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(harness.runtime.getPendingQueuedSendCount()).toBe(1)
    })
    harness.runtime.cancelPendingSends('session-1')
    releaseFirstSend?.()

    await expect(secondSend).rejects.toThrow('Chat session was reset before send could start')
    await firstSend
  })

  // https://github.com/moeru-ai/airi/pull/3853#discussion_r4958579661
  // ROOT CAUSE:
  //
  // A changed card from the full session was copied into the new scoped user message before projection.
  // Scoped turns now omit card snapshots both when recording and when building the prompt.
  it('sends only selected task history through the orchestrator (Issue #3853)', async () => {
    const harness = createHarness()
    harness.sessionMessages['session-1'].push(
      { role: 'user', id: 'task-a-saved', content: 'saved goal for this task', createdAt: 1 },
      { role: 'user', id: 'task-b-saved', content: 'saved goal for another task', createdAt: 2 },
      {
        role: 'assistant',
        id: 'task-b-card',
        content: 'Other board',
        slices: [{ type: 'part', id: 'board', kind: 'board', data: {}, state: { move: 2 }, text: 'other board state' }],
        tool_results: [],
      },
    )
    harness.contextSnapshot['fixture:shared'] = [{
      id: 'shared',
      contextId: 'fixture:shared',
      strategy: ContextUpdateStrategy.ReplaceSelf,
      text: 'context outside this task',
      createdAt: 3,
    }]
    const selected = new Set(['task-a-saved'])
    const record = vi.fn(async (message: { id: string, role: string }) => {
      expect(harness.sessionMessages['session-1'].map(item => item.id)).toContain(message.id)
      selected.add(message.id)
    })

    await harness.runtime.ingest('continue the selected task', {
      model: 'fixture',
      chatProvider: provider,
      contextScope: {
        id: 'task-a',
        assertCurrent: () => {},
        selectHistory: messages => messages.filter(message => message.id !== undefined && selected.has(message.id)),
        record,
      },
    })

    expect(harness.stream).toHaveBeenCalledOnce()
    const [, , input, options] = harness.stream.mock.calls[0]!
    expect(JSON.stringify(input)).toContain('saved goal for this task')
    expect(JSON.stringify(input)).toContain('continue the selected task')
    expect(JSON.stringify(input)).not.toContain('saved goal for another task')
    expect(JSON.stringify(input)).not.toContain('other board state')
    expect(harness.commitUserMessage.mock.calls[0]?.[1]).not.toHaveProperty('cards')
    expect(JSON.stringify(input)).not.toContain('context outside this task')
    expect(options?.contextDispatch?.scope).toBe('task-a')
    expect(record.mock.calls.map(([message]) => message.role)).toEqual(['user', 'assistant'])
    expect(harness.sessionMessages['session-1'].map(item => item.id)).toContain('task-b-saved')
  })

  it('rejects a stale queued task before storing or dispatching it', async () => {
    const harness = createHarness()
    const released = Promise.withResolvers<void>()
    harness.stream.mockImplementationOnce(() => released.promise)
    const first = harness.runtime.ingest('hold the queue', { model: 'fixture', chatProvider: provider })
    let current = 'task-a'
    try {
      await vi.waitFor(() => expect(harness.stream).toHaveBeenCalledOnce())
      const stale = harness.runtime.ingest('discard this queued task input', {
        model: 'fixture',
        chatProvider: provider,
        contextScope: {
          id: 'task-a',
          assertCurrent() {
            if (current !== 'task-a')
              throw new Error('Task selection changed')
          },
          selectHistory: messages => messages,
          record: async () => {},
        },
      })
      const rejected = expect(stale).rejects.toThrow('Task selection changed')
      current = 'task-b'
      released.resolve()
      await first
      await rejected
      expect(harness.commitUserMessage).toHaveBeenCalledOnce()
      expect(harness.stream).toHaveBeenCalledOnce()
    }
    finally {
      released.resolve()
    }
  })

  // https://github.com/moeru-ai/airi/pull/2489#discussion_r3967818108
  // ROOT CAUSE:
  //
  // A queued send kept the reply target captured by the composer. Deleting that
  // target did not change the session generation, so the queued message stored a
  // dangling relation and projected the missing id into the provider prompt.
  //
  // The send must revalidate the relation against current session history after
  // asynchronous composition and immediately before append.
  it('drops a queued reply relation when its target is deleted before append', async () => {
    const harness = createHarness()
    let queuedSendContext: ChatHistoryItem | undefined
    let releaseQueuedComposition: (() => void) | undefined
    harness.runtime.hooks.onBeforeMessageComposed(async (message, context) => {
      if (message !== 'send without stale reply')
        return

      queuedSendContext = context.message
      await new Promise<void>((resolve) => {
        releaseQueuedComposition = resolve
      })
    })
    harness.sessionMessages['session-1']?.push({
      role: 'assistant',
      content: 'Reply target',
      slices: [{ type: 'text', text: 'Reply target' }],
      tool_results: [],
      id: 'deleted-reply-target',
    })
    let releaseFirstSend: (() => void) | undefined
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    const firstSend = harness.runtime.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const queuedReply = harness.runtime.ingest('send without stale reply', {
      model: 'gpt-test',
      chatProvider: provider,
      replyToMessageId: 'deleted-reply-target',
    })

    await vi.waitFor(() => {
      expect(harness.stream).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(harness.runtime.getPendingQueuedSendCount()).toBe(1)
    })
    releaseFirstSend?.()
    await vi.waitFor(() => {
      expect(releaseQueuedComposition).toBeTypeOf('function')
    })

    const sessionMessages = harness.sessionMessages['session-1']
    if (!sessionMessages)
      throw new Error('Expected the active test session to exist')

    harness.sessionMessages['session-1'] = sessionMessages
      .filter(message => message.id !== 'deleted-reply-target')
    releaseQueuedComposition?.()

    await firstSend
    await queuedReply

    const storedReply = harness.sessionMessages['session-1']
      ?.find(message => message.role === 'user' && message.content === 'send without stale reply')
    const providerUserMessage = conversationToChatMessages(harness.stream.mock.calls[1]![2]).at(-1)
    const syncedUserMessage = (harness.userAppended.at(-1) as { message?: ChatHistoryItem } | undefined)?.message

    expect(storedReply).toBeDefined()
    expect(storedReply).not.toHaveProperty('replyToMessageId')
    expect(providerUserMessage).toMatchObject({
      role: 'user',
      content: '[2026-04-25 18:47] send without stale reply',
    })
    expect(syncedUserMessage).toBeDefined()
    expect(syncedUserMessage).not.toHaveProperty('replyToMessageId')
    expect(queuedSendContext).toBeDefined()
    expect(queuedSendContext).not.toHaveProperty('replyToMessageId')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3714754876
  it('suppresses completion hooks when an active send session is deleted for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Generation checks protected message mutation during a stream, but the
    // runtime still emitted completion hooks and success analytics after the
    // provider returned for a deleted session.
    const harness = createHarness()
    const completionHook = vi.fn()
    harness.runtime.hooks.onStreamEnd(completionHook)
    harness.runtime.hooks.onAssistantResponseEnd(completionHook)
    harness.runtime.hooks.onAfterSend(completionHook)
    harness.runtime.hooks.onAssistantMessage(completionHook)
    harness.runtime.hooks.onChatTurnComplete(completionHook)

    let finishStream: (() => void) | undefined
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await new Promise<void>((resolve) => {
        finishStream = resolve
      })
      options?.onUsage?.({
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        source: 'reported',
      })
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'deleted reply' })
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    const pendingSend = harness.runtime.ingest('delete this chat', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    await vi.waitFor(() => {
      expect(harness.stream).toHaveBeenCalledTimes(1)
    })
    harness.generation.set(2)
    finishStream?.()
    await pendingSend

    expect(completionHook).not.toHaveBeenCalled()
    expect(harness.assistantAppended).toEqual([])
    expect(harness.assistantTurns).toEqual([])
    expect(harness.telemetry.assistantResponseRendered).toEqual([])
    expect(harness.telemetry.llmGeneration).toEqual([])
    expect(harness.telemetry.messageRound).toEqual([])
    expect(harness.telemetry.chatActivationSucceeded).toEqual([])
  })

  it('rejects stale generation sends before they start', async () => {
    const harness = createHarness()
    let releaseFirstSend: (() => void) | undefined
    harness.stream.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })

    const firstSend = harness.runtime.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const secondSend = harness.runtime.ingest('stale request', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    await vi.waitFor(() => {
      expect(harness.stream).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(harness.runtime.getPendingQueuedSendCount()).toBe(1)
    })
    harness.generation.set(2)
    releaseFirstSend?.()

    await firstSend
    await expect(secondSend).rejects.toThrow('Chat session was reset before send could start')
    expect(harness.stream).toHaveBeenCalledTimes(1)
  })

  it('keeps sending externally writable for UI facades', () => {
    const harness = createHarness()

    harness.runtime.setSending(true)
    expect(harness.runtime.getSending()).toBe(true)
    expect(harness.stateChanges.at(-1)).toEqual({
      activeTurns: [],
      activeSendSessionId: 'session-1',
      activeStreamingMessage: undefined,
      sending: true,
      pendingQueuedSendCount: 0,
    })

    harness.runtime.setSending(false)
    expect(harness.runtime.getSending()).toBe(false)
    expect(harness.stateChanges.at(-1)).toEqual({
      activeTurns: [],
      activeSendSessionId: undefined,
      activeStreamingMessage: undefined,
      sending: false,
      pendingQueuedSendCount: 0,
    })
  })

  // https://github.com/moeru-ai/airi/issues/2085
  it('reports the queued send target while a background session is sending for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Runtime state exposed only a global sending boolean. A window-level sync
    // layer therefore had to infer the owner from the authority's visible
    // session, which is wrong when a follower targets a background session.
    const harness = createHarness()
    let finishSend: (() => void) | undefined
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, _messages, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'background reply' })
      await new Promise<void>((resolve) => {
        finishSend = resolve
      })
    })

    const pendingSend = harness.runtime.ingest('background request', {
      model: 'gpt-test',
      chatProvider: provider,
    }, 'session-2')

    await vi.waitFor(() => {
      expect(harness.stateChanges).toContainEqual(expect.objectContaining({
        activeSendSessionId: 'session-2',
        activeStreamingMessage: expect.objectContaining({
          role: 'assistant',
          createdAt: expect.any(Number),
        }),
        sending: true,
        pendingQueuedSendCount: 0,
      }))
    })
    await vi.waitFor(() => {
      expect(harness.stream).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(harness.stateChanges).toContainEqual(expect.objectContaining({
        activeSendSessionId: 'session-2',
        activeStreamingMessage: expect.objectContaining({ content: expect.stringContaining('background') }),
      }))
    })

    finishSend?.()
    await pendingSend

    expect(harness.stateChanges.at(-1)).toEqual({
      activeTurns: [],
      activeSendSessionId: undefined,
      activeStreamingMessage: undefined,
      sending: false,
      pendingQueuedSendCount: 0,
    })
  })

  it('returns pending queued send snapshots with public fields', async () => {
    const harness = createHarness()
    let releaseFirstSend: (() => void) | undefined
    harness.stream.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })

    const queuedMessage = 'queued-message-'.repeat(12)
    const firstSend = harness.runtime.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const secondSend = harness.runtime.ingest(queuedMessage, {
      model: 'gpt-test',
      chatProvider: provider,
      attachments: [
        {
          type: 'image',
          data: 'aW1hZ2U=',
          mimeType: 'image/png',
        },
      ],
      input: {
        type: 'input:text',
        data: {
          text: 'queued input',
        },
      },
    })

    await vi.waitFor(() => {
      expect(harness.stream).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(harness.runtime.getPendingQueuedSendCount()).toBe(1)
    })

    expect(harness.runtime.getPendingQueuedSendSnapshot()).toEqual([
      {
        sessionId: 'session-1',
        generation: 1,
        cancelled: false,
        messagePreview: queuedMessage.slice(0, 120),
        hasAttachments: true,
        inputType: 'input:text',
      },
    ])

    harness.runtime.cancelPendingSends('session-1')
    releaseFirstSend?.()

    await expect(secondSend).rejects.toThrow('Chat session was reset before send could start')
    await firstSend
  })

  it('handles attachments, reasoning deltas, tool events, and assistant finalization', async () => {
    const harness = createHarness()
    const finishedAt = new Date(2026, 3, 25, 18, 48).getTime()
    let composedMessages: Message[] = []
    harness.stream.mockImplementationOnce(async (_model, _chatProvider, messages, options) => {
      composedMessages = conversationToChatMessages(messages)
      await options?.onStreamEvent?.({ type: 'reasoning-delta', text: 'thinking' })
      await options?.onStreamEvent?.({
        type: 'tool-call',
        toolCallId: 'tool-1',
        toolName: 'weather',
        args: {},
      } as StreamEvent)
      await options?.onStreamEvent?.({
        type: 'tool-result',
        toolCallId: 'tool-1',
        result: 'sunny',
      } as StreamEvent)
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'visible reply' })
      harness.now.set(finishedAt)
      await options?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('see image', {
      model: 'gpt-test',
      chatProvider: provider,
      attachments: [
        {
          type: 'image',
          data: 'aW1hZ2U=',
          mimeType: 'image/png',
        },
      ],
    })

    expect(composedMessages[1]?.content).toEqual([
      {
        type: 'text',
        text: '[2026-04-25 18:47] see image',
      },
      {
        type: 'image_url',
        image_url: {
          url: 'data:image/png;base64,aW1hZ2U=',
        },
      },
    ])
    const assistant = harness.sessionMessages['session-1']?.at(-1)
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: 'visible reply',
      categorization: {
        reasoning: 'thinking',
      },
      completedAt: finishedAt,
    })
    expect(assistant?.createdAt).toBeLessThan(finishedAt)
    expect((assistant as StreamingAssistantMessage).slices).toEqual([
      expect.objectContaining({
        type: 'tool-call',
        toolCall: expect.objectContaining({
          toolCallId: 'tool-1',
        }),
      }),
      {
        type: 'text',
        text: 'visible reply',
      },
    ])
    expect((assistant as StreamingAssistantMessage).tool_results).toEqual([
      {
        type: 'tool-call-result',
        id: 'tool-1',
        result: 'sunny',
      },
    ])
    expect(harness.assistantAppended).toHaveLength(1)
    expect(harness.foregroundResets).toHaveLength(1)
    expect(harness.settled).toEqual([{ sessionId: 'session-1', turnId: 'user-id', status: 'finished' }])
  })
})

describe('responses generated turn ownership', () => {
  it('keeps portable history and opaque continuation together for the selected adapter', async () => {
    const harness = createHarness()
    const responsesProvider: GenerationProvider = {
      generation: model => ({ protocol: 'responses', webSearch: false, model: responses({ model, baseURL: 'https://example.com/' }), config: { model, baseURL: 'https://example.com/' } }),
    }
    const [generatedTurn] = chatMessagesToTurns([{ role: 'assistant', content: 'answer' }])
    if (generatedTurn.type !== 'assistant')
      throw new Error('Expected assistant turn')
    generatedTurn.rounds[0].continuation = { protocol: 'responses', version: 2, scope: 'adapter-scope', data: [{ role: 'assistant', content: [{ type: 'reasoning', content: [], providerMetadata: { responses: { encryptedContent: 'opaque' } } }] }] }
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      await options?.onGeneratedTurn?.(generatedTurn)
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'answer' })
    })
    await harness.runtime.ingest('first', { model: 'test', chatProvider: responsesProvider })
    await harness.runtime.ingest('second', { model: 'test', chatProvider: responsesProvider })
    expect(harness.stream.mock.calls[1][2].turns).toContainEqual(generatedTurn)
    await harness.runtime.ingest('third', { model: 'test', chatProvider: provider })
    expect(harness.stream.mock.calls[2][2].turns).toContainEqual(generatedTurn)
    expect(conversationToChatMessages(harness.stream.mock.calls[2][2])).toContainEqual({ role: 'assistant', content: 'answer' })
  })

  it('aborts the active provider request when its session is cancelled', async () => {
    const harness = createHarness()
    let signal: AbortSignal | undefined
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, _messages, options) => {
      signal = options?.abortSignal
      started()
      await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal?.reason), { once: true }))
    })
    const send = harness.runtime.ingest('hello', { model: 'test', chatProvider: provider })
    await ready
    harness.runtime.cancelPendingSends('session-1')
    await send
    expect(signal?.aborted).toBe(true)
    expect(harness.assistantAppended).toHaveLength(0)
  })

  it('stores visible partial output when its session is cancelled', async () => {
    const harness = createHarness()
    const partialOutput = 'partial answer already visible in chat'
    let signal: AbortSignal | undefined
    let streamed!: () => void
    const visibleOutput = new Promise<void>((resolve) => {
      streamed = resolve
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, _messages, options) => {
      signal = options?.abortSignal
      await options?.onStreamEvent?.({ type: 'text-delta', text: partialOutput })
      streamed()
      await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal?.reason), { once: true }))
    })
    const send = harness.runtime.ingest('hello', { model: 'test', chatProvider: provider })
    await visibleOutput

    const cancelledAt = new Date(2026, 3, 25, 18, 48).getTime()
    harness.now.set(cancelledAt)
    harness.runtime.cancelPendingSends('session-1')
    await send

    expect(harness.sessionMessages['session-1']?.at(-1)).toEqual(expect.objectContaining({
      content: expect.stringContaining('partial answer'),
      interrupted: true,
      completedAt: cancelledAt,
    }))
    expect(harness.settled).toEqual([{ sessionId: 'session-1', turnId: 'user-id', status: 'cancelled' }])
    expect(harness.foregroundResets).toHaveLength(1)
  })
})

it('runs consecutive orchestrator turns through the real Responses adapter', async () => {
  const harness = createHarness()
  const requests: { input: unknown[] }[] = []
  const native = [
    { type: 'reasoning', id: 'rs-1', summary: [], encrypted_content: 'opaque' },
    { type: 'message', id: 'msg-1', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
  ]
  const fetchImpl = async (request: Request) => {
    requests.push(JSON.parse(await request.text()))
    const events = [
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'answer' },
      ...native.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { status: 'completed', output: native, usage: null } },
    ]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const provider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: false,
      model: responses({ model, baseURL: 'https://example.test/v1/', fetch: fetchImpl }),
      config: { model, baseURL: 'https://example.test/v1/' },
    }),
  }
  harness.stream.mockImplementation((model, chatProvider, context, options) => streamFrom({ model, chatProvider, conversation: context, options }))
  await harness.runtime.ingest('first', { model: 'test', chatProvider: provider })
  await harness.runtime.ingest('second', { model: 'test', chatProvider: provider })
  expect(requests).toHaveLength(2)
  expect(requests[1].input.slice(2, 4)).toEqual(native)
  expect(harness.assistantAppended).toHaveLength(2)
  expect(JSON.stringify(harness.promptProjections)).not.toContain('encrypted_content')
  // ROOT CAUSE:
  // Lifecycle snapshots retained native history after each composition.
  // Keep opaque state on the provider boundary, outside diagnostic copies.
  // https://github.com/moeru-ai/airi/pull/2477#discussion_r4015043327
  expect(JSON.stringify(harness.lifecycleRecords)).not.toContain('encrypted_content')
  expect(JSON.stringify(harness.lifecycleRecords)).toContain('answer')
})

describe('chat stickers', () => {
  it('renders a split marker once without sending it to speech or special hooks', async () => {
    const harness = createHarness()
    const stickers = [{ id: 'heart', description: 'A red heart' }]
    const literals: string[] = []
    const specials: string[] = []
    harness.runtime.hooks.onTokenLiteral(async (text) => {
      literals.push(text)
    })
    harness.runtime.hooks.onTokenSpecial(async (text) => {
      specials.push(text)
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, context, options) => {
      expect(JSON.stringify(context)).toContain('<|STICKER heart|>')
      for (const text of ['Hello! ', '<', '|STI', 'CKER heart|', '>', '<|STICKER heart|>', '<|ACT|>'])
        await options?.onStreamEvent?.({ type: 'text-delta', text })
    })
    await harness.runtime.ingest('Send a heart', { model: 'test', chatProvider: provider, stickers })
    const saved = harness.sessionMessages['session-1'].at(-1)
    expect(saved).toMatchObject({
      role: 'assistant',
      content: 'Hello! ',
      slices: [{ type: 'text', text: 'Hello! ' }, { type: 'sticker', stickerId: 'heart' }],
    })
    expect(literals.join('')).toBe('Hello! ')
    expect(specials).toEqual(['<|ACT|>'])
    expect(saved?.role === 'assistant' && saved.categorization?.speech).toBe('Hello! <|ACT|>')
  })

  it('ignores unknown IDs, model URLs, and an unfinished marker', async () => {
    const harness = createHarness()
    const stickers = [{ id: 'heart', description: 'A red heart' }]
    const specials: string[] = []
    harness.runtime.hooks.onTokenSpecial(async (text) => {
      specials.push(text)
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'Hello<|STICKER missing|><|STICKER https://example.com/image.png|><|STICKER heart' })
    })
    await harness.runtime.ingest('Hello', { model: 'test', chatProvider: provider, stickers })
    expect(harness.sessionMessages['session-1'].at(-1)).toMatchObject({ slices: [{ type: 'text', text: 'Hello' }] })
    expect(specials).toEqual([])
  })

  it('does not advertise or render stickers when the catalog is disabled', async () => {
    const harness = createHarness()
    harness.stream.mockImplementationOnce(async (_model, _provider, context, options) => {
      expect(JSON.stringify(context)).not.toContain('STICKER')
      await options?.onStreamEvent?.({ type: 'text-delta', text: 'Hello<|STICKER heart|>' })
    })
    await harness.runtime.ingest('Hello', { model: 'test', chatProvider: provider })
    expect(harness.sessionMessages['session-1'].at(-1)).toMatchObject({ slices: [{ type: 'text', text: 'Hello' }] })
  })

  it('stores a sticker-only reply and resets the limit for the next turn', async () => {
    const harness = createHarness()
    const stickers = [{ id: 'heart', description: 'A red heart' }]
    harness.stream.mockImplementation(async (_model, _provider, _context, options) => {
      await options?.onStreamEvent?.({ type: 'text-delta', text: '<|STICKER heart|>' })
    })
    for (const text of ['Send a heart', 'Send another'])
      await harness.runtime.ingest(text, { model: 'test', chatProvider: provider, stickers })
    const replies = harness.sessionMessages['session-1'].filter(message => message.role === 'assistant')
    expect(replies).toHaveLength(2)
    for (const reply of replies)
      expect(reply).toMatchObject({ content: '', slices: [{ type: 'sticker', stickerId: 'heart' }] })
  })
})

it('ignores stickers inside reasoning without consuming the visible reply allowance', async () => {
  const harness = createHarness()
  const stickers = [{ id: 'heart', description: 'A heart' }, { id: 'dog', description: 'A dog' }]
  harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
    for (const text of ['<think>Consider ', '<|STICKER heart|>', ' but decline.</think>Hello!', '<|STICKER dog|>'])
      await options?.onStreamEvent?.({ type: 'text-delta', text })
  })
  await harness.runtime.ingest('Hello', { model: 'test', chatProvider: provider, stickers })
  const reply = harness.sessionMessages['session-1'].at(-1)
  expect(reply?.role === 'assistant' && reply.slices.filter(slice => slice.type === 'sticker')).toEqual([{ type: 'sticker', stickerId: 'dog' }])
})

const REASONING_TEST_STICKERS = [
  { id: 'heart', description: 'A heart' },
  { id: 'dog', description: 'A dog' },
]

async function runReasoningStream(chunks: string[]) {
  const harness = createHarness()
  const specials: string[] = []
  const literals: string[] = []
  harness.runtime.hooks.onTokenSpecial(async (special) => {
    specials.push(special)
  })
  harness.runtime.hooks.onTokenLiteral(async (literal) => {
    literals.push(literal)
  })
  harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
    for (const text of chunks)
      await options?.onStreamEvent?.({ type: 'text-delta', text })
  })
  await harness.runtime.ingest('Hello', { model: 'test', chatProvider: provider, stickers: REASONING_TEST_STICKERS })
  const reply = harness.sessionMessages['session-1'].at(-1)
  return {
    specials,
    literals: literals.join(''),
    stickers: reply?.role === 'assistant' ? reply.slices.filter(slice => slice.type === 'sticker') : [],
    speech: reply?.role === 'assistant' ? reply.categorization?.speech : undefined,
    reasoning: reply?.role === 'assistant' ? reply.categorization?.reasoning : undefined,
  }
}

// ROOT CAUSE:
// onSpecial gated only STICKER markers with filterToSpeech(), which matched inner closing tags
// inside an outer reasoning element and left ACT and DELAY hooks unguarded.
// We fixed this by tracking open HTML5 reasoning state in createStreamingCategorizer and gating
// both sticker selection and special token hooks with isInsideReasoning().
it.each([
  {
    name: 'ordinary think block',
    chunks: [
      '<think>Maybe use ',
      '<|ACT {"expression":{"name":"happy","duration":3}}|>',
      ' or ',
      '<|DELAY 1|>',
      ' or ',
      '<|STICKER heart|>',
      '.</think>Hello! ',
      '<|ACT {"expression":{"name":"serious","duration":3}}|>',
      '<|STICKER dog|>',
    ],
    expectedSpecials: ['<|ACT {"expression":{"name":"serious","duration":3}}|>'],
    expectedStickerIds: ['dog'],
    expectedLiterals: 'Hello! ',
    expectedSpeech: 'Hello! <|ACT {"expression":{"name":"serious","duration":3}}|>',
  },
  {
    name: 'nested inner and same-name closing tags inside outer think block',
    chunks: [
      '<think><analysis>inner</analysis><think>same</think>',
      '<|ACT {"expression":null}|>',
      '<|STICKER heart|>',
      'still thinking</think>',
      '<|ACT {"expression":{"name":"smile"}}|>',
      'Hello!',
      '<|STICKER dog|>',
    ],
    expectedSpecials: ['<|ACT {"expression":{"name":"smile"}}|>'],
    expectedStickerIds: ['dog'],
    expectedLiterals: 'Hello!',
    expectedSpeech: '<|ACT {"expression":{"name":"smile"}}|>Hello!',
  },
  {
    name: 'underscore, comment, and quoted/unquoted attributes',
    chunks: [
      '<chain_of_thought data-url=https://test.example/ data-note="a >',
      ' b"><!-- </chain_of_thought>',
      '<|DELAY 1|><|STICKER heart|>',
      ' -->still</chain_of_thought>Hello!<|DELAY 2|><|STICKER dog|>',
    ],
    expectedSpecials: ['<|DELAY 2|>'],
    expectedStickerIds: ['dog'],
    expectedLiterals: 'Hello!',
    expectedSpeech: 'Hello!<|DELAY 2|>',
  },
  {
    name: 'position zero marker and uppercase closing tag with comparison and br',
    chunks: [
      '<|ACT {"emotion":{"name":"curious"}}|>',
      '<THINK>Check x < 5 and <br/>',
      '<|DELAY 1|>',
      '<|STICKER heart|>',
      '</THINK >',
      '<|ACT {"emotion":{"name":"happy"}}|>',
      'Done',
      '<|STICKER dog|>',
    ],
    expectedSpecials: [
      '<|ACT {"emotion":{"name":"curious"}}|>',
      '<|ACT {"emotion":{"name":"happy"}}|>',
    ],
    expectedStickerIds: ['dog'],
    expectedLiterals: 'Done',
    expectedSpeech: '<|ACT {"emotion":{"name":"curious"}}|> <|ACT {"emotion":{"name":"happy"}}|>Done',
  },
  {
    name: 'consecutive uppercase reasoning blocks in a single chunk without leaking reasoning',
    chunks: ['<THINK>a<|DELAY 1|></THINK>Hi<THINK>secret<|DELAY 2|></THINK>Bye'],
    expectedSpecials: [],
    expectedStickerIds: [],
    expectedLiterals: 'HiBye',
    expectedSpeech: 'Hi Bye',
  },
  {
    name: 'stray ignored closing tag inside reasoning before outer closing tag',
    chunks: ['<think>use </div></think>ok<|ACT smile|>'],
    expectedSpecials: ['<|ACT smile|>'],
    expectedStickerIds: [],
    expectedLiterals: 'ok',
    expectedSpeech: 'ok<|ACT smile|>',
  },
  {
    name: 'bare trailing `<` before special marker, sticker, or end of stream',
    chunks: ['😊 hello<<|ACT smile|>ok<|ACT wave|> and price <<|STICKER dog|>ok and x <'],
    expectedSpecials: ['<|ACT smile|>', '<|ACT wave|>'],
    expectedStickerIds: ['dog'],
    expectedLiterals: '😊 hello<ok and price <ok and x <',
    expectedSpeech: '😊 hello<<|ACT smile|>ok<|ACT wave|> and price <ok and x <',
  },
  {
    name: 'unclosed comment inside reasoning does not leak into saved speech',
    chunks: ['Hi<|ACT wave|><think>secret<!-- </think>'],
    expectedSpecials: ['<|ACT wave|>'],
    expectedStickerIds: [],
    expectedLiterals: 'Hi',
    expectedSpeech: 'Hi<|ACT wave|>',
    expectedReasoning: 'secret',
  },
  {
    name: 'ACT payload containing closing tag inside unclosed reasoning does not leak into saved speech',
    chunks: ['Hi<|ACT wave|><think><|ACT {"expression":{"name":"</think>"}}|>secret'],
    expectedSpecials: ['<|ACT wave|>'],
    expectedStickerIds: [],
    expectedLiterals: 'Hi',
    expectedSpeech: 'Hi<|ACT wave|>',
    expectedReasoning: 'secret',
  },
  {
    name: 'top-level self-closing SVG and MathML elements preserve trailing speech and markers',
    chunks: ['<think>x</think><svg/><math/><svg data-url="https://a/"/>ok<|ACT smile|>'],
    expectedSpecials: ['<|ACT smile|>'],
    expectedStickerIds: [],
    expectedLiterals: '<svg/><math/><svg data-url="https://a/"/>ok',
    expectedSpeech: '<svg/><math/><svg data-url="https://a/"/>ok<|ACT smile|>',
  },
  {
    name: 'implicitly closed HTML elements do not trap trailing speech or markers',
    chunks: ['<p>first<p>second</p>Hello<|ACT smile|>'],
    expectedSpecials: ['<|ACT smile|>'],
    expectedStickerIds: [],
    expectedLiterals: '<p>firstHello',
    expectedSpeech: '<p>first Hello<|ACT smile|>',
  },
  {
    name: 'implicitly closed select element allows trailing markers',
    chunks: ['<select>a<select><|ACT smile|>'],
    expectedSpecials: ['<|ACT smile|>'],
    expectedStickerIds: [],
    expectedLiterals: '<select>a<select>',
    expectedSpeech: '<select>a<select><|ACT smile|>',
  },
  {
    name: 'unclosed think inside closed form still suppresses trailing speech and markers',
    chunks: ['Hi<form><think>secret</form>private<|ACT nope|>'],
    expectedSpecials: [],
    expectedStickerIds: [],
    expectedLiterals: 'Hi',
    expectedSpeech: 'Hi',
  },
  {
    name: 'active formatting elements reconstructed on plain text keep reasoning gate active',
    chunks: ['Hi<b><i></b>text<', '|ACT nope|>'],
    expectedSpecials: [],
    expectedStickerIds: [],
    expectedLiterals: 'Hi',
    expectedSpeech: 'Hi',
  },
  {
    name: 'foster-parented content inside unclosed table keeps reasoning gate active',
    chunks: ['Hi<|ACT wave|><table><div>hello<|ACT nope|>'],
    expectedSpecials: ['<|ACT wave|>'],
    expectedStickerIds: [],
    expectedLiterals: 'Hi',
    expectedSpeech: 'Hi<|ACT wave|>',
  },
  {
    name: 'stray ignored end tag inside unclosed reasoning still suppresses markers',
    chunks: ['<think>hello</div>', '<|ACT nope|>still</think>ok<|ACT yes|>'],
    expectedSpecials: ['<|ACT yes|>'],
    expectedStickerIds: [],
    expectedLiterals: 'ok',
    expectedSpeech: 'ok<|ACT yes|>',
  },
  {
    name: 'fake closing tag inside attribute value within reasoning',
    chunks: [
      '<think><span title="</think><|ACT smile|><|STICKER heart|>secret">x</',
      'span></think>ok<|STICKER dog|>',
    ],
    expectedSpecials: [],
    expectedStickerIds: ['dog'],
    expectedLiterals: 'ok',
    expectedSpeech: 'ok',
  },
  {
    name: 'split closing tag across chunks after comparison',
    chunks: [
      '<think>Compare a < b <',
      '/think>',
      '<|ACT {"motion":"wave"}|>',
      'Hi',
      '<|STICKER dog|>',
    ],
    expectedSpecials: ['<|ACT {"motion":"wave"}|>'],
    expectedStickerIds: ['dog'],
    expectedLiterals: 'Hi',
    expectedSpeech: '<|ACT {"motion":"wave"}|>Hi',
  },
])('suppresses reasoning markers and preserves visible speech and stickers for $name', async ({
  chunks,
  expectedSpecials,
  expectedStickerIds,
  expectedLiterals,
  expectedSpeech,
  expectedReasoning,
}) => {
  const result = await runReasoningStream(chunks)
  expect(result).toMatchObject({
    specials: expectedSpecials,
    literals: expectedLiterals,
    stickers: expectedStickerIds.map(stickerId => ({ type: 'sticker', stickerId })),
    speech: expectedSpeech,
    ...(expectedReasoning !== undefined ? { reasoning: expectedReasoning } : {}),
  })
})

it('keeps reasoning gating and streamed speech invariant across chunk split boundaries', async () => {
  for (const tag of ['think', 'thought', 'reasoning', 'chain_of_thought']) {
    const sample = `<${tag}><|DELAY 1|><|STICKER heart|>hidden</${tag}><|STICKER dog|>ok`
    for (let i = 1; i < sample.length; i++) {
      expect(await runReasoningStream([sample.slice(0, i), sample.slice(i)])).toMatchObject({
        specials: [],
        literals: 'ok',
        stickers: [{ type: 'sticker', stickerId: 'dog' }],
        speech: 'ok',
      })
    }
  }

  const attrFakeClose = '<think><span title="</think><|ACT smile|><|STICKER heart|>secret">x</span></think>ok<|STICKER dog|>'
  for (let i = 1; i < attrFakeClose.length; i++) {
    expect(await runReasoningStream([attrFakeClose.slice(0, i), attrFakeClose.slice(i)])).toMatchObject({
      specials: [],
      literals: 'ok',
      stickers: [{ type: 'sticker', stickerId: 'dog' }],
      speech: 'ok',
    })
  }

  const actFakeClose = 'Hi<|ACT wave|><think><|ACT {"expression":{"name":"</think>"}}|>secret'
  for (let i = 1; i < actFakeClose.length; i++) {
    expect(await runReasoningStream([actFakeClose.slice(0, i), actFakeClose.slice(i)])).toMatchObject({
      specials: ['<|ACT wave|>'],
      literals: 'Hi',
      stickers: [],
      speech: 'Hi<|ACT wave|>',
      reasoning: 'secret',
    })
  }

  for (const sample of ['<svg/>ok', '<math/>ok', '<svg data-url="https://a/"/>ok', '<svg/><svg/>ok', '<svg/><math/>ok']) {
    expect(await runReasoningStream([sample])).toMatchObject({
      specials: [],
      literals: sample,
      stickers: [],
      speech: sample,
    })
  }

  for (const multiForeign of ['<svg/><svg/>ok', '<svg/><math/>ok']) {
    for (let i = 1; i < multiForeign.length; i++) {
      for (let j = i + 1; j < multiForeign.length; j++) {
        expect(await runReasoningStream([multiForeign.slice(0, i), multiForeign.slice(i, j), multiForeign.slice(j)])).toMatchObject({
          specials: [],
          literals: multiForeign,
          stickers: [],
          speech: multiForeign,
        })
      }
    }
  }

  for (const [chunks, expectedLiteral, expectedSpeech] of [
    [['<think>x', '</think>OK<svg/>'], 'OK<svg/>', 'OK<svg/>'],
    [['<think>x', '</think>Hello < 1000'], 'Hello < 1000', 'Hello < 1000'],
  ] as const) {
    expect(await runReasoningStream([...chunks])).toMatchObject({
      specials: [],
      literals: expectedLiteral,
      stickers: [],
      speech: expectedSpeech,
    })
  }

  const afterThinkComparison = '<think>x</think>Hello < 1000'
  for (let i = 1; i < afterThinkComparison.length; i++) {
    expect(await runReasoningStream([afterThinkComparison.slice(0, i), afterThinkComparison.slice(i)])).toMatchObject({
      specials: [],
      literals: 'Hello < 1000',
      stickers: [],
      speech: 'Hello < 1000',
    })
  }

  for (const [sample, expected] of [
    ['<form><think>secret</form>private<|ACT nope|>', { specials: [], literals: '', speech: undefined }],
    ['<b><i></b>text<|ACT nope|>', { specials: [], literals: '', speech: undefined }],
    ['<table><div>hello<|ACT nope|>', { specials: [], literals: '', speech: undefined }],
    ['<select>a<select><|ACT smile|>', { specials: ['<|ACT smile|>'], literals: '<select>a<select>', speech: '<select>a<select><|ACT smile|>' }],
    ['<p>first<hr>Hello<|ACT smile|>', { specials: ['<|ACT smile|>'], literals: '<p>first<hr>Hello', speech: '<p>first<hr>Hello<|ACT smile|>' }],
  ] as const) {
    for (let i = 1; i < sample.length; i++) {
      expect(await runReasoningStream([sample.slice(0, i), sample.slice(i)])).toMatchObject(expected)
    }
  }

  const implicitParagraph = '<p>first<p>second</p>Hello<|ACT smile|>'
  for (let i = 1; i < implicitParagraph.length; i++) {
    const result = await runReasoningStream([implicitParagraph.slice(0, i), implicitParagraph.slice(i)])
    expect(result.specials).toEqual(['<|ACT smile|>'])
    expect(result.speech).toBe('<p>first Hello<|ACT smile|>')
    expect(['<p>firstHello', 'Hello']).toContain(result.literals)
  }

  for (const [chunks, expectedLiterals, expectedSpeech] of [
    [['a <', ' b<th', 'ink>secret', '</think>Hi'], 'a < bHi', 'a < b Hi'],
    [['a <', ' b<th', 'ink>secret'], 'a < b', 'a < b'],
    [['a <', '<thin', 'k>secret', '</think>Hi'], 'a <Hi', 'a < Hi'],
    [['<p>first', '<p>se', 'cond', '</p>Hello'], '<p>firstHello', '<p>first Hello'],
    [['<p><a>first', '<p>second', '</p>Hello'], '<p>', '<p>'],
    [['<p><a>first', '<p>second<b>xx</b><|ACT nope|>', '</p>Hello'], '<p>', '<p>'],
  ] as const) {
    expect(await runReasoningStream([...chunks])).toMatchObject({
      specials: [],
      literals: expectedLiterals,
      stickers: [],
      speech: expectedSpeech,
    })
  }

  for (const [sample, expected] of [
    ['<think><template>secret<|ACT nope|></template></think>ok<|ACT yes|>', { specials: ['<|ACT yes|>'], literals: 'ok', speech: 'ok<|ACT yes|>' }],
    ['<think><template>secret<|ACT nope|>', { specials: [], literals: '', speech: undefined }],
    ['a\uE000<think<|ACT nope|>>secret</think>ok<|ACT yes|>', { specials: ['<|ACT yes|>'], literals: 'a\uE000ok', speech: 'a\uE000 ok<|ACT yes|>' }],
    ['a&#xE000;<think<|ACT nope|>>secret</think>ok<|ACT yes|>', { specials: ['<|ACT yes|>'], literals: 'a&#xE000;ok', speech: 'a&#xE000; ok<|ACT yes|>' }],
    ['<tr><|STICKER heart|>secret</tr>ok<|STICKER dog|>', { specials: [], literals: 'ok', stickers: [{ type: 'sticker', stickerId: 'dog' }], speech: 'ok' }],
    ['<tr><td>x</td>secret<|ACT nope|><|STICKER heart|></tr>ok<|STICKER dog|>', { specials: [], literals: 'ok', stickers: [{ type: 'sticker', stickerId: 'dog' }], speech: 'ok' }],
    ['<tbody><tr><td>x</td></tr><|ACT nope|></tbody>ok<|ACT yes|>', { specials: ['<|ACT yes|>'], literals: 'ok', speech: 'ok<|ACT yes|>' }],
    ['<colgroup>Hello<|ACT smile|>', { specials: ['<|ACT smile|>'], literals: '<colgroup>Hello', speech: '<colgroup>Hello<|ACT smile|>' }],
    ['<colgroup>   Hello<|ACT smile|>', { specials: ['<|ACT smile|>'], literals: '<colgroup>   Hello', speech: '<colgroup>   Hello<|ACT smile|>' }],
    ['<colgroup>   </colgroup>ok<|ACT smile|>', { specials: ['<|ACT smile|>'], literals: 'ok', speech: 'ok<|ACT smile|>' }],
  ] as const) {
    for (let i = 1; i < sample.length; i++) {
      expect(await runReasoningStream([sample.slice(0, i), sample.slice(i)])).toMatchObject(expected)
    }
  }

  const activeAnchor = '<p><a>first<p>second</p>Hello<|ACT nope|>'
  for (let i = 1; i < activeAnchor.length; i++) {
    const result = await runReasoningStream([activeAnchor.slice(0, i), activeAnchor.slice(i)])
    expect(result.specials).toEqual([])
    expect(result.literals).not.toContain('Hello')
    expect(result.speech ?? '').not.toContain('Hello')
  }

  for (const foreignTag of ['svg', 'math']) {
    const sample = `<think>x</think><${foreignTag}/>ok<|ACT smile|>`
    for (let i = 1; i < sample.length; i++) {
      expect(await runReasoningStream([sample.slice(0, i), sample.slice(i)])).toMatchObject({
        specials: ['<|ACT smile|>'],
        literals: `<${foreignTag}/>ok`,
        stickers: [],
        speech: `<${foreignTag}/>ok<|ACT smile|>`,
      })
    }
  }

  const comparison = 'a < b <|ACT smile|>'
  for (let i = 1; i < comparison.length; i++) {
    expect(await runReasoningStream([comparison.slice(0, i), comparison.slice(i)])).toMatchObject({
      specials: ['<|ACT smile|>'],
      literals: 'a < b ',
      stickers: [],
      speech: 'a < b <|ACT smile|>',
    })
  }

  const malformed = '<think<|DELAY 1|><|STICKER heart|>>hidden</think><|STICKER dog|>ok'
  const unsplitMalformed = await runReasoningStream([malformed])
  const splitMalformed = await runReasoningStream(['<think', '<|DELAY 1|><|STICKER heart|>>hidden</think><|STICKER dog|>ok'])
  expect(splitMalformed).toEqual(unsplitMalformed)
  expect(splitMalformed.specials).toEqual([])
  expect(splitMalformed.literals).toBe('ok')
  expect(splitMalformed.stickers).toEqual([{ type: 'sticker', stickerId: 'dog' }])
  expect(splitMalformed.speech).toBe('ok')
  expect(splitMalformed.reasoning).toBe('hidden')
})

it.each([
  ['settled before tool call with leading space', true, ' b<|ACT smile|>', ' b', 'price < b<|ACT smile|>'],
  ['arriving with tool call and letters right after `<`', false, 'ok<|ACT smile|>', 'ok', 'price <ok<|ACT smile|>'],
])('keeps a trailing bare `<` before a tool call slice and final speech when %s', async (_label, settled, afterText, expectedAfterSlice, expectedSpeech) => {
  const harness = createHarness()
  const specials: string[] = []
  const call = { type: 'tool-call', toolCallId: 'call-price', toolCallType: 'function', toolName: 'lookup', args: '{}' } as const
  harness.runtime.hooks.onTokenSpecial(async (special) => {
    specials.push(special)
  })
  harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
    void options?.onStreamEvent?.({ type: 'text-delta', text: 'price <' })
    if (settled)
      await new Promise(resolve => setTimeout(resolve, 20))
    void options?.onStreamEvent?.(call)
    void options?.onStreamEvent?.({ type: 'tool-result', toolCallId: 'call-price', result: 'ok' })
    void options?.onStreamEvent?.({ type: 'text-delta', text: afterText })
    await options?.onStreamEvent?.({ type: 'finish' })
  })

  await harness.runtime.ingest('check', { model: 'test', chatProvider: provider })
  const saved = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
  expect(saved?.role === 'assistant' && saved.slices).toEqual([
    { type: 'text', text: 'price <' },
    { type: 'tool-call', toolCall: call },
    { type: 'text', text: expectedAfterSlice },
  ])
  expect(saved?.role === 'assistant' && saved.categorization?.speech).toBe(expectedSpeech)
  expect(specials).toEqual(['<|ACT smile|>'])
})

it('keeps reasoning gated across tool calls without backfilling withheld open tags into post-tool slices', async () => {
  const harness = createHarness()
  const specials: string[] = []
  const call = { type: 'tool-call', toolCallId: 'call-open', toolCallType: 'function', toolName: 'lookup', args: '{}' } as const
  harness.runtime.hooks.onTokenSpecial(async (special) => {
    specials.push(special)
  })
  harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
    void options?.onStreamEvent?.({ type: 'text-delta', text: '<think>secret' })
    void options?.onStreamEvent?.(call)
    void options?.onStreamEvent?.({ type: 'tool-result', toolCallId: 'call-open', result: 'ok' })
    void options?.onStreamEvent?.({ type: 'text-delta', text: '<|ACT hidden|></think>Hi<|ACT yes|>' })
    await options?.onStreamEvent?.({ type: 'finish' })
  })
  await harness.runtime.ingest('check', { model: 'test', chatProvider: provider })
  const savedThink = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
  expect(savedThink?.role === 'assistant' && savedThink.slices).toEqual([
    { type: 'tool-call', toolCall: call },
    { type: 'text', text: 'Hi' },
  ])
  expect(specials).toEqual(['<|ACT yes|>'])

  specials.length = 0
  harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
    void options?.onStreamEvent?.({ type: 'text-delta', text: '<p>first' })
    void options?.onStreamEvent?.(call)
    void options?.onStreamEvent?.({ type: 'tool-result', toolCallId: 'call-open', result: 'ok' })
    void options?.onStreamEvent?.({ type: 'text-delta', text: '<p>second</p>Hello<|ACT yes|>' })
    await options?.onStreamEvent?.({ type: 'finish' })
  })
  await harness.runtime.ingest('check-2', { model: 'test', chatProvider: provider })
  const savedP = harness.sessionMessages['session-1'].findLast(message => message.role === 'assistant')
  expect(savedP?.role === 'assistant' && savedP.slices).toEqual([
    { type: 'tool-call', toolCall: call },
    { type: 'text', text: 'Hello' },
  ])
  expect(specials).toEqual(['<|ACT yes|>'])
})

it('keeps escaped sticker markers out of the saved speech categorization', async () => {
  const harness = createHarness()
  const stickers = [{ id: 'heart', description: 'A heart' }]
  harness.stream.mockImplementationOnce(async (_model, _provider, _context, options) => {
    await options?.onStreamEvent?.({ type: 'text-delta', text: 'Hello!<{\'|\'}STICKER heart{\'|\'}>' })
  })
  await harness.runtime.ingest('Hello', { model: 'test', chatProvider: provider, stickers })
  expect(harness.sessionMessages['session-1'].at(-1)).toMatchObject({
    categorization: { speech: 'Hello!' },
    slices: [{ type: 'text', text: 'Hello!' }, { type: 'sticker', stickerId: 'heart' }],
  })
})

// https://github.com/moeru-ai/airi/pull/2714#issuecomment-5976485328
// ROOT CAUSE:
// Reading a shared catalog at execution time ignored request-owned eligibility and changed queued sends.
// Copying catalogs at enqueue preserves each request's provider, prompt, and sticker selection.
it('isolates sticker catalogs, providers, and supplements across concurrent and queued requests (PR #2714)', async () => {
  let activeProvider = 'provider-a'
  const harness = createHarness(() => activeProvider)
  const held = Promise.withResolvers<void>()
  const started: string[] = []
  const heart = [{ id: 'heart', description: 'A heart' }]
  harness.systemPromptSupplement.set('Supplement A')
  harness.stream.mockImplementation(async (model, _provider, context, options) => {
    started.push(model)
    const prompt = JSON.stringify(context)
    if (model === 'first') {
      expect(prompt).toContain('Supplement A')
      expect(prompt).not.toContain('Supplement B')
      expect(prompt).toContain('<|STICKER heart|>')
      expect(prompt).not.toContain('<|STICKER dog|>')
      expect(options?.providerId).toBe('provider-a')
      await held.promise
    }
    else if (model === 'other') {
      expect(prompt).toContain('Supplement B')
      expect(prompt).not.toContain('Supplement A')
      expect(prompt).toContain('<|STICKER dog|>')
      expect(prompt).not.toContain('<|STICKER heart|>')
      expect(options?.providerId).toBe('provider-b')
    }
    else {
      expect(prompt).toContain('Queued supplement')
      expect(prompt).not.toContain('Changed supplement')
      expect(options?.providerId).toBe('provider-a')
    }
    await options?.onStreamEvent?.({ type: 'text-delta', text: 'Reply <|STICKER heart|><|STICKER dog|>' })
  })
  const first = harness.runtime.ingest('first', { model: 'first', chatProvider: provider, stickers: heart }, 'session-1')
  const queued = harness.runtime.ingest('queued', { model: 'queued', chatProvider: provider, systemPromptSupplement: 'Queued supplement', stickers: heart }, 'session-1')
  heart[0]!.id = 'changed'
  activeProvider = 'provider-b'
  harness.systemPromptSupplement.set('Supplement B')
  const other = harness.runtime.ingest('other', { model: 'other', chatProvider: provider, stickers: [{ id: 'dog', description: 'A dog' }] }, 'session-2')
  try {
    await expect.poll(() => started).toContain('other')
    await other
    harness.systemPromptSupplement.set('Changed supplement')
    expect(started).toEqual(['first', 'other'])
  }
  finally {
    held.resolve()
    await Promise.all([first, queued, other])
  }
  const replies = harness.sessionMessages['session-1']!.filter(message => message.role === 'assistant')
  expect(replies).toHaveLength(2)
  for (const reply of replies) {
    expect(reply.slices.filter(slice => slice.type === 'sticker')).toEqual([{ type: 'sticker', stickerId: 'heart' }])
    expect(reply.categorization?.speech).toBe('Reply ')
  }
  expect(harness.sessionMessages['session-2']!.at(-1)).toMatchObject({
    slices: [{ type: 'text', text: 'Reply ' }, { type: 'sticker', stickerId: 'dog' }],
    categorization: { speech: 'Reply ' },
  })
})
