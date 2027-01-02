import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { LanguageModel, LanguageModelOptions, TextEvent, Message as V1Message } from '@xsai/text'

import type { Conversation } from '../messages/types'
import type { Message } from '../types/chat'

import { getDefinedProvider, getGenerationProvider } from '@proj-airi/provider-inference'
import { XSAIError } from '@xsai/shared'
import { tool } from '@xsai/text'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { chatMessagesToTurns, conversationToChatMessages } from '../messages/chat-completions'
import { NetworkFailure } from './failure'
import { isContentArrayRelatedError, streamFrom } from './llm-service'

function eventsStream(events: TextEvent[]): ReadableStream<TextEvent> {
  return new ReadableStream<TextEvent>({
    start(controller) {
      for (const event of events)
        controller.enqueue(event)
      controller.close()
    },
  })
}

function createModelProvider(
  modelFn: LanguageModel,
  baseURL = 'https://example.com/',
): GenerationProvider {
  return {
    generation: model => ({
      protocol: 'chat-completions',
      model: modelFn,
      config: { model, baseURL },
    }),
  }
}

it('reads edited model, prompt, provider and tools before a tool continuation request', async () => {
  const live = { model: 'model-a', prompt: 'First prompt', baseURL: 'https://first.example/', toolName: 'first_tool', temperature: 0.2 }
  const snapshots: Array<{ model: string, prompt: string, baseURL: string, toolName?: string, temperature?: number }> = []
  const initialMessages: Message[] = [
    { role: 'system', content: 'First prompt' },
    { role: 'user', content: 'Use a tool' },
  ]

  const createMockModel = (modelName: string, baseURL: string): LanguageModel => async (options) => {
    const input = Array.isArray(options.input) ? options.input : []
    snapshots.push({
      model: modelName,
      prompt: String(input.find(message => message.role === 'system')?.content),
      baseURL,
      toolName: options.tools?.[0]?.name,
      temperature: options.temperature,
    })

    if (snapshots.length === 1) {
      return eventsStream([
        { type: 'step.start' },
        { type: 'content.end', index: 0, content: { type: 'tool-call', callId: 'call-1', name: 'first_tool', arguments: '{}' } },
        {
          type: 'step.end',
          status: 'completed',
          reason: 'tool-calls',
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', callId: 'call-1', name: 'first_tool', arguments: '{}' }],
          },
        },
      ])
    }

    return eventsStream([
      { type: 'step.start' },
      { type: 'text.delta', index: 0, delta: 'Finished' },
      {
        type: 'step.end',
        status: 'completed',
        reason: 'stop',
        message: { role: 'assistant', content: 'Finished' },
      },
    ])
  }

  const liveProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'chat-completions',
      model: createMockModel(model, live.baseURL),
      config: { model, baseURL: live.baseURL },
    }),
  }

  await streamFrom({
    model: live.model,
    chatProvider: liveProvider,
    conversation: { turns: chatMessagesToTurns(initialMessages) },
    options: {
      resolveStep: async () => ({
        model: live.model,
        chatProvider: liveProvider,
        providerId: 'live',
        systemPrompt: live.prompt,
        temperature: live.temperature,
        tools: [tool({
          name: live.toolName,
          description: 'Current tool',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => {
            live.model = 'model-b'
            live.prompt = 'Edited prompt'
            live.baseURL = 'https://second.example/'
            live.toolName = 'second_tool'
            live.temperature = 0.7
            return 'done'
          },
        })],
      }),
    },
  })

  expect(snapshots).toEqual([
    { model: 'model-a', prompt: 'First prompt', baseURL: 'https://first.example/', toolName: 'first_tool', temperature: 0.2 },
    { model: 'model-b', prompt: 'Edited prompt', baseURL: 'https://second.example/', toolName: 'second_tool', temperature: 0.7 },
  ])
})

// https://github.com/moeru-ai/airi/pull/2708
// ROOT CAUSE:
// The tool loop kept fields that the next provider omitted.
// Clear provider-owned fields before xsAI sends the next request.
it('clears provider credentials and request transport after a tool switches provider (PR #2708)', async () => {
  let useFirstProvider = true
  const seenConfigs: Array<{ apiKey?: string, baseURL: string | URL, reasoningEffort?: string }> = []
  const makeModel = (cfg: { apiKey?: string, baseURL: string | URL, reasoningEffort?: string }): LanguageModel => async (options) => {
    seenConfigs.push({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, reasoningEffort: options.reasoningEffort })
    if (seenConfigs.length === 1) {
      return eventsStream([
        { type: 'step.start' },
        {
          type: 'step.end',
          status: 'completed',
          reason: 'tool-calls',
          message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'c1', name: 'switch', arguments: '{}' }] },
        },
      ])
    }
    return eventsStream([
      { type: 'step.start' },
      { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'done' } },
    ])
  }
  const chatProvider: GenerationProvider = {
    generation: (model) => {
      const config = useFirstProvider
        ? { model, baseURL: 'https://first.example/v1/', apiKey: 'first-secret', reasoningEffort: 'high' as const }
        : { model, baseURL: 'https://second.example/v1/' }
      return { protocol: 'chat-completions', model: makeModel(config), config }
    },
  }

  await streamFrom({
    model: 'test',
    chatProvider,
    conversation: { turns: [{ type: 'user', id: 'user', content: [{ type: 'text', text: 'test' }] }] },
    options: {
      resolveStep: async () => ({
        model: 'test',
        chatProvider,
        providerId: 'test',
        systemPrompt: '',
        tools: [tool({
          name: 'switch',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            useFirstProvider = false
            return 'switched'
          },
        })],
      }),
    },
  })

  expect(seenConfigs).toEqual([
    { apiKey: 'first-secret', baseURL: 'https://first.example/v1/', reasoningEffort: 'high' },
    { apiKey: undefined, baseURL: 'https://second.example/v1/', reasoningEffort: undefined },
  ])
})

describe('catalog model prefixes', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // https://github.com/moeru-ai/airi/issues/3432
  it.each([
    ['fixed', false],
    ['resolved', true],
  ])('sends the bare Agent Plan model ID on each step with %s step settings (Issue #3432)', async (_label, resolvesSteps) => {
    const requests: Array<{ url: string, model: string }> = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      requests.push({ url: request.url, model: (await request.json()).model })
      const choice = requests.length === 1
        ? { index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }
        : { index: 0, delta: { role: 'assistant', content: 'Finished' }, finish_reason: 'stop' }
      return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })

    const definition = getDefinedProvider('volcengine-agent-plan')
    if (!definition)
      throw new Error('Volcengine Agent Plan is not registered.')
    const baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3'
    const chatProvider = getGenerationProvider(await definition.createProvider({ apiKey: 'test-key', baseUrl }))
    if (!chatProvider)
      throw new Error('Volcengine Agent Plan must support chat.')

    const model = 'volcengine-agent-plan/glm-5.4'
    const tools = [tool({ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute: () => 'found' })]
    await streamFrom({
      model,
      chatProvider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'Look it up.' }]) },
      options: resolvesSteps
        ? { resolveStep: async () => ({ model, chatProvider, providerId: 'volcengine-agent-plan', systemPrompt: '', tools }) }
        : { tools },
    })

    const expectedRequest = { url: `${baseUrl}/chat/completions`, model: 'glm-5.4' }
    expect(requests).toEqual([expectedRequest, expectedRequest])
  })
})

describe('streamFrom tool errors', () => {
  it('uses the supplied audio transcript before a string-only provider request', async () => {
    const receivedInputs: Array<LanguageModelOptions['input']> = []
    const provider = createModelProvider(async (options) => {
      receivedInputs.push(options.input)
      return eventsStream([
        { type: 'step.start' },
        { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'ok' } },
      ])
    })
    const conversation: Conversation = { turns: [{ id: 'recording', type: 'user', content: [{ type: 'audio', format: 'wav', data: 'YXVkaW8=' }] }] }
    const project = vi.fn(async (): Promise<Conversation> => ({ turns: [{ id: 'recording', type: 'user', content: [{ type: 'text', text: 'Spoken request' }] }] }))
    await streamFrom({ model: 'text', chatProvider: provider, conversation, options: { supportsContentArray: false, prepareStringContent: project } })
    expect(project).toHaveBeenCalledOnce()
    expect(receivedInputs[0]).toEqual([{ role: 'user', content: 'Spoken request' }])
    expect(conversation.turns[0]).toMatchObject({ content: [{ type: 'audio', format: 'wav', data: 'YXVkaW8=' }] })
  })

  it('retains completed tools when a provider switch requires an audio text projection', async () => {
    let model = 'audio'
    const requests: V1Message[][] = []
    const chatProvider: GenerationProvider = {
      generation: currentModel => ({
        protocol: 'chat-completions',
        model: async (options) => {
          requests.push(structuredClone(Array.isArray(options.input) ? options.input : []))
          if (requests.length === 1) {
            return eventsStream([
              { type: 'step.start' },
              {
                type: 'step.end',
                status: 'completed',
                reason: 'tool-calls',
                message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'call-1', name: 'lookup', arguments: '{}' }] },
              },
            ])
          }
          return eventsStream([
            { type: 'step.start' },
            { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'Finished' } },
          ])
        },
        config: { model: currentModel, baseURL: `https://${currentModel}.example/` },
      }),
    }
    const conversation: Conversation = { turns: [{ id: 'recording', type: 'user', content: [{ type: 'audio', format: 'wav', data: 'YXVkaW8=' }] }] }
    const project = vi.fn(async (current: Conversation): Promise<Conversation> => {
      const projected = structuredClone(current)
      for (const turn of projected.turns) {
        if (turn.type === 'user')
          turn.content = turn.content.map(part => part.type === 'audio' ? { type: 'text', text: 'Spoken request' } : part)
      }
      return projected
    })
    await streamFrom({
      model,
      chatProvider,
      conversation,
      options: {
        resolveStep: async () => ({
          model,
          chatProvider,
          providerId: 'live',
          systemPrompt: '',
          tools: [tool({
            name: 'lookup',
            inputSchema: { type: 'object', properties: {} },
            execute: () => {
              model = 'text'
              return 'lookup result'
            },
          })],
        }),
        contentArrayCompatibility: new Map([['https://text.example/-text', false]]),
        prepareStringContent: project,
      },
    })
    expect(project).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual([
      { role: 'user', content: 'Spoken request' },
      { role: 'assistant', content: [{ type: 'tool-call', callId: 'call-1', name: 'lookup', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', callId: 'call-1', output: 'lookup result' }] },
    ])
    expect(conversation.turns).toHaveLength(1)
    expect(conversation.turns[0]).toMatchObject({ content: [{ type: 'audio' }] })
  })

  it('emits the final xsAI messages after all tool rounds finish', async () => {
    const onGeneratedTurn = vi.fn()
    let callCount = 0
    const provider = createModelProvider(async () => {
      callCount += 1
      if (callCount === 1) {
        return eventsStream([
          { type: 'step.start' },
          {
            type: 'step.end',
            status: 'completed',
            reason: 'tool-calls',
            message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'call-weather', name: 'weather', arguments: '{}' }] },
          },
        ])
      }
      return eventsStream([
        { type: 'step.start' },
        { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'The weather is sunny.' } },
      ])
    })

    await streamFrom({
      model: 'model-a',
      chatProvider: provider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'Check the weather.' }]) },
      options: {
        tools: [tool({ name: 'weather', inputSchema: { type: 'object', properties: {} }, execute: () => 'sunny' })],
        onGeneratedTurn,
      },
    })

    expect(onGeneratedTurn).toHaveBeenCalledTimes(1)
    expect(onGeneratedTurn.mock.calls[0][0].rounds).toHaveLength(2)
    expect(conversationToChatMessages({ turns: [onGeneratedTurn.mock.calls[0][0]] })).toEqual([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call-weather', type: 'function', function: { name: 'weather', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call-weather', content: 'sunny' },
      { role: 'assistant', content: 'The weather is sunny.' },
    ])
  })

  it('emits the reported token totals once', async () => {
    const onUsage = vi.fn()
    const provider = createModelProvider(async () => eventsStream([
      { type: 'step.start' },
      {
        type: 'step.end',
        status: 'completed',
        reason: 'stop',
        message: { role: 'assistant', content: 'hi' },
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      },
    ]))

    await streamFrom({
      model: 'model-a',
      chatProvider: provider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'hello' }]) },
      options: { onUsage },
    })

    expect(onUsage).toHaveBeenCalledTimes(1)
    expect(onUsage).toHaveBeenCalledWith({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
      source: 'reported',
    })
  })

  it('marks usage unavailable when the provider omits the final usage chunk', async () => {
    const onUsage = vi.fn()
    const provider = createModelProvider(async () => eventsStream([
      { type: 'step.start' },
      { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'hi' } },
    ]))

    await streamFrom({
      model: 'model-a',
      chatProvider: provider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'hello' }]) },
      options: { onUsage },
    })

    expect(onUsage).toHaveBeenCalledWith({ source: 'unavailable' })
  })

  it('tags a provider request that got no response as a network failure', async () => {
    const typeErrorProvider = createModelProvider(async () => {
      throw new TypeError('Failed to fetch')
    })

    await expect(streamFrom({
      model: 'model-a',
      chatProvider: typeErrorProvider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'hello' }]) },
    })).rejects.toBeInstanceOf(NetworkFailure)

    const xsaiNetworkProvider = createModelProvider(async () => {
      throw new XSAIError('network-error', 'Failed to fetch', { cause: new TypeError('Failed to fetch') })
    })

    await expect(streamFrom({
      model: 'model-a',
      chatProvider: xsaiNetworkProvider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'hello' }]) },
    })).rejects.toBeInstanceOf(NetworkFailure)
  })

  it('does not fail a completed generation when the usage observer throws', async () => {
    const provider = createModelProvider(async () => eventsStream([
      { type: 'step.start' },
      { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'hi' } },
    ]))

    await expect(streamFrom({
      model: 'model-a',
      chatProvider: provider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'hello' }]) },
      options: {
        onUsage: () => {
          throw new Error('analytics unavailable')
        },
      },
    })).resolves.toBeUndefined()
  })

  it('maps xsai tool-error results to AIRI tool-error events without wrapping tools', async () => {
    const events: unknown[] = []
    let step = 0
    const failingTool = tool({
      name: 'play_chess',
      description: 'Start chess.',
      inputSchema: { type: 'object', properties: {} },
      execute: vi.fn(() => {
        throw new Error('Focus mode does not accept game-state mutation inputs.')
      }),
    })

    const provider = createModelProvider(async () => {
      step += 1
      if (step === 1) {
        return eventsStream([
          { type: 'step.start' },
          {
            type: 'step.end',
            status: 'completed',
            reason: 'tool-calls',
            message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'call-1', name: 'play_chess', arguments: '{}' }] },
          },
        ])
      }
      return eventsStream([
        { type: 'step.start' },
        { type: 'text.delta', index: 0, delta: 'ok' },
        { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'ok' } },
      ])
    })

    await streamFrom({
      model: 'model-a',
      chatProvider: provider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'play chess' }]) },
      options: {
        tools: [failingTool],
        onStreamEvent: (event) => {
          events.push(event)
        },
      },
    })

    expect(events).toContainEqual({
      type: 'tool-error',
      isError: true,
      result: 'Tool "play_chess" execution failed: Focus mode does not accept game-state mutation inputs.',
      toolCallId: 'call-1',
    })
    expect(events).toContainEqual({ type: 'text-delta', text: 'ok' })
    expect(events).toContainEqual({ type: 'finish' })
  })

  it('rejects when the finish listener throws instead of leaving the stream pending', async () => {
    const provider = createModelProvider(async () => eventsStream([
      { type: 'step.start' },
      { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'hi' } },
    ]))

    await expect(streamFrom({
      model: 'model-a',
      chatProvider: provider,
      conversation: { turns: chatMessagesToTurns([{ role: 'user', content: 'hello' }]) },
      options: {
        onStreamEvent: async (event) => {
          if (event.type === 'finish')
            throw new Error('finish listener failed')
        },
      },
    })).rejects.toThrow('finish listener failed')
  })
})

describe('chat protocol compatibility', () => {
  function projectChat(messages: Parameters<typeof chatMessagesToTurns>[0], supportsContentArray = true) {
    return conversationToChatMessages({ turns: chatMessagesToTurns(messages) }, supportsContentArray)
  }
  it('rewrites internal `error`-role messages as user-role narrations', () => {
    const out = projectChat([{ role: 'error', content: 'Remote sent 400' }])
    expect(out).toEqual([
      { role: 'user', content: 'User encountered error: Remote sent 400' },
    ])
  })

  it('flattens text-only content arrays to a string by default', () => {
    const out = projectChat([{
      role: 'user',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'text', text: ' there' },
      ],
    }])
    expect(out).toEqual([{ role: 'user', content: 'hi there' }])
  })

  it('preserves multimodal arrays when supportsContentArray is true (default)', () => {
    const message: Message = {
      role: 'user',
      content: [
        { type: 'text', text: 'see this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ],
    }
    const out = projectChat([message])
    expect(out[0]).toEqual(message)
  })

  it('issue #1500: drops image_url parts and flattens to string when supportsContentArray=false', () => {
    const out = projectChat([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      },
    ], false)
    expect(out).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('issue #1500: drops audio/file parts when supportsContentArray=false', () => {
    const out = projectChat([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'q' },
          { type: 'input_audio', input_audio: { data: 'AAA', format: 'wav' } },
          { type: 'file', file: { file_id: 'f_1' } },
        ],
      },
    ], false)
    expect(out).toEqual([{ role: 'user', content: 'q' }])
  })

  it('passes string content through untouched regardless of the flag', () => {
    expect(projectChat([{ role: 'user', content: 'plain' }], true))
      .toEqual([{ role: 'user', content: 'plain' }])
    expect(projectChat([{ role: 'user', content: 'plain' }], false))
      .toEqual([{ role: 'user', content: 'plain' }])
  })
})

describe('isContentArrayRelatedError', () => {
  it('issue #1500: detects the Rust/serde "expected a string" wire error', () => {
    const wire = 'Remote sent 400 response: {"error":{"message":"Failed to deserialize the JSON body into the target type: messages[7]: invalid type: sequence, expected a string at line 1 column 5603","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}'
    expect(isContentArrayRelatedError(wire)).toBe(true)
    expect(isContentArrayRelatedError(new Error(wire))).toBe(true)
  })

  it('detects the Pydantic/Python "Input should be a valid string" variant', () => {
    expect(isContentArrayRelatedError('messages.0.content: Input should be a valid string'))
      .toBe(true)
    expect(isContentArrayRelatedError('messages.3.content expected string, got list'))
      .toBe(true)
  })

  it('does not false-positive on unrelated 400s', () => {
    expect(isContentArrayRelatedError('Remote sent 400 response: model not found')).toBe(false)
    expect(isContentArrayRelatedError('Remote sent 401 response: invalid api key')).toBe(false)
    expect(isContentArrayRelatedError('Tool call failed: invalid schema for function')).toBe(false)
    expect(isContentArrayRelatedError(undefined)).toBe(false)
  })
})

it('preserves native Chat reasoning for an unchanged turn and drops it on a model switch', async () => {
  const receivedInputs: Array<LanguageModelOptions['input']> = []
  const assistantMessage: V1Message = {
    role: 'assistant',
    content: [
      { type: 'reasoning', content: [{ type: 'text', text: 'provider state' }], providerMetadata: { chat: { reasoning_field: 'reasoning_content' } } },
      { type: 'text', text: 'answer' },
    ],
  }
  const provider = createModelProvider(async (options) => {
    receivedInputs.push(structuredClone(options.input))
    return eventsStream([
      { type: 'step.start' },
      { type: 'step.end', status: 'completed', reason: 'stop', message: assistantMessage },
    ])
  })
  const context: Conversation = { turns: [] }
  await streamFrom({
    model: 'test',
    chatProvider: provider,
    conversation: context,
    options: { onGeneratedTurn: (turn) => { context.turns.push(turn) } },
  })
  await streamFrom({ model: 'test', chatProvider: provider, conversation: context })
  expect(receivedInputs[1]).toEqual([assistantMessage])
  await streamFrom({ model: 'another', chatProvider: provider, conversation: context })
  expect(receivedInputs[2]).toEqual([{ role: 'assistant', content: 'answer' }])
})

it('does not publish a generated turn when the terminal event consumer fails', async () => {
  const onGeneratedTurn = vi.fn()
  const provider = createModelProvider(async () => eventsStream([
    { type: 'step.start' },
    { type: 'step.end', status: 'completed', reason: 'stop', message: { role: 'assistant', content: 'hi' } },
  ]))
  await expect(streamFrom({
    model: 'test',
    chatProvider: provider,
    conversation: { turns: [] },
    options: {
      onGeneratedTurn,
      onStreamEvent: (event) => {
        if (event.type === 'finish')
          throw new Error('terminal consumer failed')
      },
    },
  })).rejects.toThrow('terminal consumer failed')
  expect(onGeneratedTurn).not.toHaveBeenCalled()
})
