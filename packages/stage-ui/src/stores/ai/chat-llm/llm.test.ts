import type { StreamFromOptions } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { Tool, ExecutableTool as XsaiExecutableTool } from '@xsai/text'

import type { ExecutableTool } from './tools'

import { chat } from '@xsai/text-chat'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { isToolRelatedError, useLLM } from './llm'
import { useLlmToolsStore } from './tools'

const {
  streamFromMock,
  mcpMock,
  debugMock,
  listModelsMock,
  modelsMock,
} = vi.hoisted(() => ({
  streamFromMock: vi.fn(),
  mcpMock: vi.fn(async (): Promise<Tool[]> => []),
  debugMock: vi.fn(async (): Promise<Tool[]> => []),
  listModelsMock: vi.fn(async () => [{ id: 'model-a' }]),
  modelsMock: vi.fn((options: Record<string, unknown>) => ({ options })),
}))

vi.mock('@proj-airi/core-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proj-airi/core-agent')>()
  return { ...actual, streamFrom: streamFromMock }
})

vi.mock('@xsai/model', () => ({
  listModels: listModelsMock,
  models: modelsMock,
}))

vi.mock('../../../tools', () => ({
  mcp: mcpMock,
  debug: debugMock,
  // NOTICE: the resolver imports `createWebSearchTools` from the tools barrel, so
  // the mock must expose it or module loading fails with a missing-export error.
  createWebSearchTools: vi.fn(async (): Promise<Tool[]> => []),
}))

const provider: GenerationProvider = {
  generation: model => ({ protocol: 'chat-completions', model: chat({ baseURL: 'https://example.com/', model }), config: { model, baseURL: 'https://example.com/' } }),
}

const customTool: XsaiExecutableTool = {
  name: 'custom-tool',
  description: 'Custom tool.',
  inputSchema: { schema: { type: 'object', properties: {} } },
  execute: vi.fn(async () => 'ok'),
}

const helloTurns = { turns: [{ id: 'user', type: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }] }

/** Runs the tool resolution that the core runtime runs, and returns the resolved tool names. */
async function resolvedToolNames(input: StreamFromOptions): Promise<string[]> {
  if (input.options?.resolveStep) {
    const step = await input.options.resolveStep()
    return (step.tools ?? []).map(tool => tool.name)
  }

  const tools = await input.builtinToolsResolver!(input.model, input.chatProvider)
  return [
    ...tools.map(tool => tool.name),
    ...(typeof input.options?.tools === 'function'
      ? (await input.options.tools())?.map(tool => tool.name) ?? []
      : input.options?.tools?.map(tool => tool.name) ?? []),
  ]
}

function runtimeTool(id: string, name: string, description: string): ExecutableTool {
  return {
    id,
    name,
    description,
    inputSchema: { schema: { type: 'object', properties: {} } },
    execute: vi.fn(async () => 'ok'),
  }
}

describe('useLLM', () => {
  beforeEach(() => {
    streamFromMock.mockReset()
    mcpMock.mockClear()
    debugMock.mockClear()
    listModelsMock.mockClear()
    modelsMock.mockClear()
    setActivePinia(createPinia())
  })

  it('lists models through a v1 model catalog', async () => {
    const store = useLLM()

    await expect(store.models('https://example.com/v1', 'secret')).resolves.toEqual([{ id: 'model-a' }])
    expect(modelsMock).toHaveBeenCalledWith({ apiKey: 'secret', baseURL: 'https://example.com/v1/' })
    expect(listModelsMock).toHaveBeenCalledWith({ options: { apiKey: 'secret', baseURL: 'https://example.com/v1/' } })
    await expect(store.models('', 'secret')).resolves.toEqual([])
  })

  it('forwards the finish event from the core stream once', async () => {
    streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
      await resolvedToolNames(input)
      await input.options?.onStreamEvent?.({ type: 'finish' })
    })

    const onStreamEvent = vi.fn()
    await useLLM().stream('model-a', provider, helloTurns, { onStreamEvent })

    expect(onStreamEvent).toHaveBeenCalledTimes(1)
    expect(onStreamEvent).toHaveBeenCalledWith({ type: 'finish' })
  })

  it('does not replay a turn after a tool starts and a later request rejects content arrays', async () => {
    streamFromMock.mockImplementationOnce(async (input: StreamFromOptions) => {
      await input.options?.onStreamEvent?.({ type: 'tool-call', toolCallId: 'call-1', toolCallType: 'function', toolName: 'write', args: '{}' })
      throw new Error('messages[0]: invalid type: sequence, expected a string')
    })

    await expect(useLLM().stream('model-a', provider, { turns: [] })).rejects.toThrow('expected a string')
    expect(streamFromMock).toHaveBeenCalledOnce()
  })

  it('retries once after a content-array rejection before any tool starts', async () => {
    streamFromMock
      .mockRejectedValueOnce(new Error('messages[0]: invalid type: sequence, expected a string'))
      .mockImplementation(async (input: StreamFromOptions) => {
        await input.options?.onStreamEvent?.({ type: 'finish' })
      })

    await expect(useLLM().stream('model-a', provider, helloTurns)).resolves.toBeUndefined()

    expect(streamFromMock).toHaveBeenCalledTimes(2)
    const compatibility = streamFromMock.mock.calls[1][0].options.contentArrayCompatibility as Map<string, boolean>
    expect(compatibility.get('https://example.com/-model-a')).toBe(false)
  })

  it('keeps sending tools after a request fails with an invalid tool schema', async () => {
    streamFromMock.mockRejectedValueOnce(new Error('Invalid schema for function \'broken\': \'dict\' is not valid under any of the given schemas'))
    await expect(useLLM().stream('model-a', provider, helloTurns, { tools: [customTool] })).rejects.toThrow('Invalid schema')

    let toolNames: string[] = []
    streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
      toolNames = await resolvedToolNames(input)
    })
    await useLLM().stream('model-a', provider, helloTurns, { tools: [customTool] })

    expect(toolNames).toContain('custom-tool')
  })

  it('records tool incompatibility for the model when the provider reports no tool support', async () => {
    streamFromMock.mockRejectedValueOnce(new Error('model-a does not support tools'))
    await expect(useLLM().stream('model-a', provider, helloTurns, { tools: [customTool] })).rejects.toThrow('does not support tools')

    streamFromMock.mockImplementation(async () => {})
    await useLLM().stream('model-a', provider, helloTurns, { tools: [customTool] })

    const compatibility = streamFromMock.mock.calls[1][0].options.toolsCompatibility as Map<string, boolean>
    expect(compatibility.get('https://example.com/-model-a')).toBe(false)
  })

  it('records tool incompatibility for the model that a resolved step selects', async () => {
    streamFromMock.mockImplementationOnce(async (input: StreamFromOptions) => {
      await input.options?.resolveStep!()
      throw new Error('model-b does not support tools')
    })
    await expect(useLLM().stream('model-a', provider, helloTurns, {
      tools: [customTool],
      resolveStep: async () => ({ model: 'model-b', chatProvider: provider, providerId: 'test', systemPrompt: '' }),
    })).rejects.toThrow('does not support tools')

    streamFromMock.mockImplementation(async () => {})
    await useLLM().stream('model-a', provider, helloTurns, { tools: [customTool] })
    await useLLM().stream('model-b', provider, helloTurns, { tools: [customTool] })

    const compatibility = streamFromMock.mock.calls[1][0].options.toolsCompatibility as Map<string, boolean>
    expect(compatibility.get('https://example.com/-model-b')).toBe(false)
    expect(compatibility.get('https://example.com/-model-a')).not.toBe(false)
  })

  it('sends the request tools with each resolved step', async () => {
    let toolNames: string[] = []
    streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
      toolNames = await resolvedToolNames(input)
    })

    await useLLM().stream('model-a', provider, helloTurns, {
      tools: [customTool],
      resolveStep: async () => ({ model: 'model-b', chatProvider: provider, providerId: 'test', systemPrompt: '' }),
    })

    expect(toolNames).toContain('custom-tool')
    expect(toolNames).toContain('builtIn_emitSparkCommand')
  })

  // https://github.com/moeru-ai/airi/pull/2902#discussion_r4237815781
  // ROOT CAUSE:
  //
  // The Stage resolveStep wrapper loaded tools before Core applied toolsEnabled.
  // A rejected lazy resolver stopped a tool-free request before the SDK call.
  // Gate Stage tool loading without skipping the live model settings.
  it('skips a rejected lazy tool resolver while retaining live settings (PR #2902)', async () => {
    let resolvedStep: Awaited<ReturnType<NonNullable<NonNullable<StreamFromOptions['options']>['resolveStep']>>> | undefined
    streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
      resolvedStep = await input.options?.resolveStep?.()
    })
    const tools = vi.fn(async (): Promise<Tool[]> => {
      throw new Error('Disabled tool resolver must not run.')
    })
    const resolveStep = vi.fn(async () => ({
      model: 'model-b',
      chatProvider: provider,
      providerId: 'test',
      systemPrompt: 'Live system prompt.',
      temperature: 0.4,
      topP: 0.8,
      tools: [customTool],
    }))

    await expect(useLLM().stream('model-a', provider, helloTurns, {
      toolsEnabled: false,
      supportsTools: true,
      toolChoice: 'required',
      tools,
      resolveStep,
    })).resolves.toBeUndefined()

    expect(resolveStep).toHaveBeenCalledOnce()
    expect(tools).not.toHaveBeenCalled()
    expect(mcpMock).not.toHaveBeenCalled()
    expect(debugMock).not.toHaveBeenCalled()
    expect(streamFromMock).toHaveBeenCalledOnce()
    expect(streamFromMock.mock.calls[0]?.[0]?.options?.toolsEnabled).toBe(false)
    expect(resolvedStep?.model).toBe('model-b')
    expect(resolvedStep?.systemPrompt).toBe('Live system prompt.')
    expect(resolvedStep?.temperature).toBe(0.4)
    expect(resolvedStep?.topP).toBe(0.8)
    expect(resolvedStep?.tools).toBeUndefined()
  })

  it('skips a rejected lazy tool resolver without live settings', async () => {
    streamFromMock.mockImplementation(async () => {})
    const tools = vi.fn(async (): Promise<Tool[]> => {
      throw new Error('Disabled tool resolver must not run.')
    })

    await expect(useLLM().stream('model-a', provider, helloTurns, { toolsEnabled: false, tools })).resolves.toBeUndefined()

    expect(tools).not.toHaveBeenCalled()
    expect(mcpMock).not.toHaveBeenCalled()
    expect(streamFromMock).toHaveBeenCalledOnce()
    expect(streamFromMock.mock.calls[0]?.[0]?.options?.toolsEnabled).toBe(false)
  })

  for (const toolsEnabled of [undefined, true]) {
    it(`keeps lazy tool loading with live settings when toolsEnabled is ${toolsEnabled}`, async () => {
      let toolNames: string[] = []
      streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
        toolNames = await resolvedToolNames(input)
      })
      const tools = vi.fn(async () => [customTool])

      await useLLM().stream('model-a', provider, helloTurns, {
        toolsEnabled,
        tools,
        resolveStep: async () => ({ model: 'model-b', chatProvider: provider, providerId: 'test', systemPrompt: '' }),
      })

      expect(tools).toHaveBeenCalledOnce()
      expect(mcpMock).toHaveBeenCalledOnce()
      expect(toolNames).toContain('custom-tool')
      expect(toolNames).toContain('builtIn_emitSparkCommand')
    })
  }

  it('merges runtime-registered tools from the llm-tools store into the builtin tool resolver', async () => {
    const llmToolsStore = useLlmToolsStore()
    llmToolsStore.addTools(
      runtimeTool('mcp:runtime_sync_mcp_status', 'runtime_sync_mcp_status', 'Sync runtime MCP status.'),
      runtimeTool('plugin:chess:runtime_open_chess_board', 'runtime_open_chess_board', 'Open the runtime chess board.'),
    )

    let toolNames: string[] = []
    streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
      toolNames = await resolvedToolNames(input)
    })
    await useLLM().stream('model-a', provider, { turns: [{ id: 'user', type: 'user', content: [{ type: 'text', text: 'play chess' }] }] })

    expect(toolNames).toEqual(expect.arrayContaining([
      'runtime_sync_mcp_status',
      'runtime_open_chess_board',
    ]))
  })

  it('prefers runtime-registered tools when duplicate tool names collide with builtin tools', async () => {
    const llmToolsStore = useLlmToolsStore()
    const builtinTool: XsaiExecutableTool = {
      name: 'duplicate_runtime_tool',
      description: 'Builtin version.',
      inputSchema: { schema: { type: 'object', properties: {} } },
      execute: vi.fn(async () => 'ok'),
    }
    mcpMock.mockResolvedValueOnce([builtinTool])
    llmToolsStore.addTools(runtimeTool('plugin:runtime:duplicate_runtime_tool', 'duplicate_runtime_tool', 'Runtime version.'))

    let tools: Tool[] = []
    streamFromMock.mockImplementation(async (input: StreamFromOptions) => {
      tools = await input.builtinToolsResolver!(input.model, input.chatProvider)
    })
    await useLLM().stream('model-a', provider, { turns: [{ id: 'user', type: 'user', content: [{ type: 'text', text: 'play chess' }] }] })

    const duplicateNameTools = tools.filter(tool => tool.name === 'duplicate_runtime_tool')
    expect(duplicateNameTools).toHaveLength(1)
    expect(duplicateNameTools[0]).toMatchObject({
      name: 'duplicate_runtime_tool',
      description: 'Runtime version.',
    })
  })
})

describe('isToolRelatedError', () => {
  const positives: [provider: string, msg: string][] = [
    ['ollama', 'llama3 does not support tools'],
    ['ollama', 'phi does not support tools'],
    ['openrouter', 'No endpoints found that support tool use'],
    ['azure', 'Functions are not supported at this time'],
    ['azure', 'Unrecognized request argument supplied: tools'],
    ['azure', 'Unrecognized request arguments supplied: tool_choice, tools'],
    ['google', 'Tool use with function calling is unsupported'],
    ['anthropic', 'This model does not support function calling'],
    ['anthropic', 'does not support function_calling'],
    ['cloudflare', 'tools is not supported'],
    ['cloudflare', 'tool is not supported for this model'],
    ['cloudflare', 'tools are not supported'],
  ]

  const negatives = [
    'network error',
    'timeout',
    'rate limit exceeded',
    'invalid api key',
    'model not found',
    'context length exceeded',
    '',
    // One invalid schema or one malformed tool call says nothing about the model.
    'Invalid schema for function \'myFunc\': \'dict\' is not valid under any of the given schemas',
    'invalid_function_parameters',
    'invalid function parameters',
    'tool_use_failed',
    'Error code: tool_use_failed - Failed to call a function',
  ]

  for (const [providerName, msg] of positives) {
    it(`matches [${providerName}]: "${msg}"`, () => {
      expect(isToolRelatedError(msg)).toBe(true)
      expect(isToolRelatedError(new Error(msg))).toBe(true)
    })
  }

  for (const msg of negatives) {
    it(`rejects: "${msg}"`, () => {
      expect(isToolRelatedError(msg)).toBe(false)
      expect(isToolRelatedError(new Error(msg))).toBe(false)
    })
  }
})
