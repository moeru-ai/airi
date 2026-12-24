import type { GenerationProvider } from '@proj-airi/provider-inference'

import type { AssistantTurn, Conversation } from '../messages/types'
import type { ChatHistoryItem, ChatStreamEventContext } from '../types/chat'
import type { StreamOptions } from '../types/llm'
import type { ChatOrchestratorRuntimeDeps } from './chat-orchestrator-runtime'

import { chat } from '@xsai/text-chat'
import { describe, expect, it, vi } from 'vitest'

import { createChatOrchestratorRuntime } from './chat-orchestrator-runtime'

const provider: GenerationProvider = {
  generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.com/' }), config: { model, baseURL: 'https://example.com/' } }),
}

type Stream = (model: string, chatProvider: GenerationProvider, conversation: Conversation, options?: StreamOptions) => Promise<void>

function createHarness(options: Partial<Pick<ChatOrchestratorRuntimeDeps, 'getSystemPrompt'>> = {}) {
  const messages: Record<string, ChatHistoryItem[]> = {}
  const stream = vi.fn<Stream>(async (_model, _provider, _conversation, streamOptions) => {
    await streamOptions?.onStreamEvent?.({ type: 'text-delta', text: 'reply' })
    await streamOptions?.onStreamEvent?.({ type: 'finish' })
  })
  const runtime = createChatOrchestratorRuntime({
    session: {
      getSessionMessages: sessionId => messages[sessionId] ?? [],
      commitAssistantMessage: async (sessionId, message) => {
        (messages[sessionId] ??= []).push(message)
      },
      commitUserMessage: async (sessionId, message) => {
        (messages[sessionId] ??= []).push(message)
        return { status: 'inserted', messageId: message.id }
      },
      getSessionGeneration: () => 1,
    },
    context: { ingest: vi.fn(), snapshot: () => ({}) },
    foregroundStream: { patch: vi.fn(), reset: vi.fn() },
    llm: { stream },
    getActiveSessionId: () => 'session-1',
    getActiveProvider: () => 'mock-provider',
    ...options,
  })
  const prompt = (call = 0) => JSON.stringify(stream.mock.calls[call]?.[2])
  return { runtime, messages, stream, prompt }
}

describe('chat orchestrator host options', () => {
  it('forwards the decision-step budget to the Core Agent stream', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('Continue the task.', { model: 'test', chatProvider: provider, maxSteps: 12 })

    expect(harness.stream.mock.calls[0]?.[3]?.maxSteps).toBe(12)
  })

  // A notice tells the conversation about earlier work. History keeps it marked as a notice, never as owner speech.
  it('stores a notice with its source, marks it in every prompt, and marks the reply as proactive', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('The task finished.', { model: 'test', chatProvider: provider, notice: { source: 'recipe:Research' } })
    await harness.runtime.ingest('what did it find?', { model: 'test', chatProvider: provider })

    expect(harness.messages['session-1']?.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(harness.messages['session-1']?.[0]).toMatchObject({ content: 'The task finished.', notice: { source: 'recipe:Research' } })
    expect(harness.messages['session-1']?.[1]).toMatchObject({ proactive: { source: 'recipe:Research' } })
    expect(harness.messages['session-1']?.[1]).toMatchObject({ slices: [{ type: 'text', text: 'reply' }] })
    expect(harness.prompt(0)).toContain('[Notice from recipe:Research, not a message from the owner.]')
    expect(harness.prompt(0)).toContain('Speak about this notice only if it fits now')
    // A later turn still knows the result, and only the request that delivered the notice offers silence.
    expect(harness.prompt(1)).toContain('[Notice from recipe:Research, not a message from the owner.]')
    expect(harness.prompt(1)).not.toContain('Speak about this notice only if it fits now')
    expect(harness.stream.mock.calls[1]?.[2].turns.find(turn => turn.type === 'user' && turn.notice)).toMatchObject({ notice: { source: 'recipe:Research' } })
  })

  it('leaves stored system messages out of the prompt, and reads identity per session', async () => {
    const harness = createHarness({ getSystemPrompt: sessionId => `identity of ${sessionId}` })
    harness.messages['session-1'] = [
      { role: 'system', content: 'stored identity', id: 'system' },
    ]

    await harness.runtime.ingest('main question', { model: 'test', chatProvider: provider })

    expect(harness.prompt()).toContain('identity of session-1')
    expect(harness.prompt()).not.toContain('stored identity')
    expect(harness.prompt()).toContain('main question')
  })

  // A recipe that the owner starts with `/` joins the owner's message and stays there for later requests.
  it('stores invoked recipes with the user message and keeps their steps in later prompts', async () => {
    const harness = createHarness()

    await harness.runtime.ingest('/focus plan my day', { model: 'test', chatProvider: provider, invoked: [{ kind: 'steps', name: 'Focus', instructions: 'Give one next step.' }] })
    await harness.runtime.ingest('and then?', { model: 'test', chatProvider: provider })

    expect(harness.messages['session-1']?.[0]).toMatchObject({ role: 'user', content: '/focus plan my day', invoked: [{ kind: 'steps', name: 'Focus', instructions: 'Give one next step.' }] })
    expect(harness.prompt(0)).toContain('Give one next step.')
    expect(harness.prompt(1)).toContain('[The owner used the recipe \\"Focus\\".')
  })

  it('stores no reply for an empty answer, but keeps a notice reply that only called a tool', async () => {
    const harness = createHarness()
    harness.stream.mockImplementationOnce(async (_model, _provider, _conversation, streamOptions) => {
      await streamOptions?.onStreamEvent?.({ type: 'finish' })
    })
    harness.stream.mockImplementationOnce(async (_model, _provider, _conversation, streamOptions) => {
      await streamOptions?.onStreamEvent?.({ type: 'tool-call', toolCallId: 'look', toolCallType: 'function', toolName: 'look', args: '{}' })
      await streamOptions?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('first', { model: 'test', chatProvider: provider })
    await harness.runtime.ingest('second', {
      model: 'test',
      chatProvider: provider,
      notice: { source: 'recipe:Research' },
    })

    expect(harness.messages['session-1']?.map(message => message.role)).toEqual(['user', 'user', 'assistant'])
  })

  // https://github.com/moeru-ai/airi/issues/2988
  // ROOT CAUSE:
  //
  // Raw provider text can contain ACT markers that parsing removes.
  // Before this fix, `fullText.trim()` treated those markers as visible replies.
  //
  // We now check parsed text, stickers, and tool calls before storing notice replies.
  // After this fix, replies without visible output stay silent.
  it('does not store an Issue #2988 notice reply that only contains reasoning and an ACT marker', async () => {
    const harness = createHarness()
    const generatedTurn: AssistantTurn = {
      type: 'assistant',
      id: 'turn-1',
      status: 'completed',
      rounds: [{ id: 'round-1', content: [], toolInvocations: [], projectionIssues: [] }],
    }
    harness.stream.mockImplementationOnce(async (_model, _provider, _conversation, streamOptions) => {
      await streamOptions?.onStreamEvent?.({ type: 'text-delta', text: '<think>Reasoning.</think><|ACT {"emotion":"neutral"}|>' })
      await streamOptions?.onGeneratedTurn?.(generatedTurn)
      await streamOptions?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('The task finished.', {
      model: 'test',
      chatProvider: provider,
      notice: { source: 'recipe:Research' },
    })

    expect(harness.messages['session-1']?.map(message => message.role)).toEqual(['user'])
  })

  it('keeps a notice reply that only contains a valid sticker', async () => {
    const harness = createHarness()
    harness.stream.mockImplementationOnce(async (_model, _provider, _conversation, streamOptions) => {
      await streamOptions?.onStreamEvent?.({ type: 'text-delta', text: '<|STICKER wave|>' })
      await streamOptions?.onStreamEvent?.({ type: 'finish' })
    })

    await harness.runtime.ingest('The task finished.', {
      model: 'test',
      chatProvider: provider,
      notice: { source: 'recipe:Research' },
      stickers: [{ id: 'wave', description: 'A wave' }],
    })

    expect(harness.messages['session-1']?.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(harness.messages['session-1']?.[1]).toMatchObject({ slices: [{ type: 'sticker', stickerId: 'wave' }] })
  })

  // The owner hears local replies and notice replies. A scene reply returns as text, and background work stays silent.
  // The context marks a notice, so the host can tell it from a reply to the owner.
  it('speaks only the replies to the owner, and marks a notice reply', async () => {
    const harness = createHarness()
    const replies: Array<Pick<ChatStreamEventContext, 'speaks'> & { notice?: unknown }> = []
    harness.runtime.hooks.onBeforeSend(async (_message, context) => {
      replies.push({ speaks: context.speaks, notice: context.message.role === 'user' ? context.message.notice : undefined })
    })

    await harness.runtime.ingest('local', { model: 'test', chatProvider: provider })
    await harness.runtime.ingest('scene', { model: 'test', chatProvider: provider, scene: true }, 'scene-session')
    await harness.runtime.ingest('task', { model: 'test', chatProvider: provider, background: true }, 'recipe-session')
    await harness.runtime.ingest('The task finished.', { model: 'test', chatProvider: provider, notice: { source: 'recipe:Research' } })

    expect(replies).toEqual([
      { speaks: true, notice: undefined },
      { speaks: false, notice: undefined },
      { speaks: false, notice: undefined },
      { speaks: true, notice: { source: 'recipe:Research' } },
    ])
  })
})
