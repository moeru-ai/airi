import type { JsonSchema } from 'xsschema'

import type { McpExecutionOptions, McpToolRuntime } from './mcp'

import { streamFrom } from '@proj-airi/core-agent'
import { createOpenAICompatibleProvider } from '@proj-airi/provider-inference'
import { describe, expect, it, vi } from 'vitest'

import { withDescribedImages } from '../stores/ai/chat-llm/tool-images'
import { createMcpTools, mcp, MCP_AGENT_EXECUTION_PROMPT, MCP_CALL_TOOL_NAME, MCP_LIST_TOOL_NAME } from './mcp'

const endedDiscovery = {
  isError: true,
  content: [{ type: 'text', text: expect.stringContaining('already ended for this assistant turn') }],
}

function turnOptions(sessionId: string, turnId?: string): McpExecutionOptions {
  return { callId: 'list', attribution: { sessionId, turnId } }
}

function createRuntime(): McpToolRuntime {
  return {
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
  }
}

describe('mcp tool images', () => {
  it.each(['chat-completions', 'responses'] as const)('sends a screenshot as an image on the next %s request', async (protocol) => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pP8WwAAAABJRU5ErkJggg=='
    const imageUrl = `data:image/png;base64,${data}`
    const metadata = { structuredContent: { frame: { width: 1, height: 1 } }, dispatchOutcome: 'response_received' } as const
    const direct = [{ serverName: 'airi-terminal', name: 'airi-terminal::computer_observe', toolName: 'computer_observe', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] as const
    const runtime = createRuntime()
    vi.mocked(runtime.callTool).mockResolvedValue({
      ...metadata,
      content: [{ type: 'text', text: 'Display captured.' }, { type: 'image', data, mimeType: 'image/png' }],
    })
    const tools = await createMcpTools(runtime, { direct })
    const requests: Record<string, unknown>[][] = []
    const call = { name: 'computer_observe', arguments: '{}' }
    const fetch = async (request: Request) => {
      const parsed = JSON.parse(await request.clone().text())
      requests.push(protocol === 'responses' ? parsed.input : parsed.messages)
      const first = requests.length === 1
      const output = first ? [{ type: 'function_call', call_id: 'observe-1', ...call }] : []
      const events = protocol === 'responses'
        ? [...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })), { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }]
        : [{ choices: [{ index: 0, delta: first
            ? { tool_calls: [{ index: 0, id: 'observe-1', type: 'function', function: call }] }
            : { content: 'Done.' }, finish_reason: first ? 'tool_calls' : 'stop' }] }]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    }
    const chatProvider = createOpenAICompatibleProvider({ baseURL: 'https://example.com/v1/', fetch, protocol })

    await streamFrom({ model: 'fixture', chatProvider, conversation: { turns: [] }, options: {
      tools,
      prepareConversation: async context => context,
    } })

    expect(requests).toHaveLength(2)
    if (protocol === 'responses') {
      const response = requests[1].find(item => item.call_id === 'observe-1' && item.type === 'function_call_output')
      expect(response?.output).toEqual([
        { type: 'input_text', text: 'Display captured.' },
        { type: 'input_image', image_url: imageUrl },
        { type: 'input_text', text: JSON.stringify(metadata) },
      ])
    }
    else {
      // Chat Completions tool messages carry only text. The image follows in a user message.
      const index = requests[1].findIndex(item => item.tool_call_id === 'observe-1')
      expect(requests[1][index]).toMatchObject({ role: 'tool', content: `Display captured.${JSON.stringify(metadata)}` })
      expect(requests[1][index + 1]).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      })
    }
    expect(JSON.stringify(requests[1]).split(data)).toHaveLength(2)
  })

  it('lets the vision model describe an image returned through the MCP router', async () => {
    const runtime = createRuntime()
    vi.mocked(runtime.callTool).mockResolvedValue({ content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }] })
    const tools = await createMcpTools(runtime, { proxy: 'active' })
    const proxy = tools.find(tool => tool.name === MCP_CALL_TOOL_NAME)!
    const describe = vi.fn(async () => 'A settings window.')
    const result = await withDescribedImages(proxy, describe).execute({ name: 'fixture::capture', arguments: '{}' }, { callId: 'describe' })

    expect(describe).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,aW1hZ2U=')
    expect(result).toEqual([{ type: 'text', text: '[Image description from the vision model]\nA settings window.\n[End image description]' }])
  })
})

describe('mcp Agent execution prompt', () => {
  it('keeps scoped app lists and dry-run evidence from ending an available task early', () => {
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('businessVerification.status stays unknown for these checks.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('use computer_observe to receive the current pixels.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Pass execution.executionId from computer_act to computer_verify')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('That link does not prove that the new observation is the post-state of that action.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('The Agent runtime compacts conversation context. The bundled Computer Use path provides AUV desktop observation and input plus Terminal process control.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Use stable computer_* and terminal_exec tools first.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('A supported-app list names apps accepted by desktop open and focus tools.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Inspect running processes and known install paths with available Terminal or process tools.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Use paths from the user and prior observations before default install paths.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('inspect registered app paths, Start Menu shortcuts, and known library roots')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Never use it to emulate mouse or keyboard input or bypass Host approval.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Continue with non-GUI discovery and approved launch steps.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('External MCP tools are Host-selected and can be injected on demand.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Complete safe, authorized steps and verify their effects before you report a blocker for later gameplay.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Do not claim that a requested app is unavailable or a game cannot be played based only on a supported-app list.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Do not repeat an action after a lost or unclear result. Inspect the current state first.')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Prefer a simple read-only terminal_exec command for local file')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Use computer_observe and computer_act for visual or GUI tasks')
    expect(MCP_AGENT_EXECUTION_PROMPT).toContain('Do not rephrase it or switch to a GUI to bypass the same refusal')
  })
})

describe('tools mcp schema', () => {
  it('keeps generic MCP routing out of the default Agent catalog', async () => {
    const direct = [{ serverName: 'fixture', name: 'fixture::terminal_exec', toolName: 'terminal_exec', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] as const

    expect((await createMcpTools(createRuntime(), { direct })).map(tool => tool.name)).toEqual(['terminal_exec'])
  })

  it('registers the secondary route only when the Host opts in', async () => {
    const tools = await createMcpTools(createRuntime(), { proxy: 'explicit' })
    const list = tools.find(tool => tool.name === 'builtIn_mcpListTools')
    const call = tools.find(tool => tool.name === 'builtIn_mcpCallTool')

    expect(list).toMatchObject({ defaultActive: false, requiresExplicitSelection: true })
    expect(call).toMatchObject({ defaultActive: false, requiresExplicitSelection: true })
  })

  it('limits secondary MCP routing to Host-selected servers while preserving direct tools', async () => {
    const runtime = createRuntime()
    const bundledComputerAct = {
      serverName: 'airi-terminal',
      name: 'airi-terminal::computer_act',
      toolName: 'computer_act',
      exposure: 'direct',
      inputSchema: { type: 'object', properties: {} },
    } as const
    const bundledDesktopClick = {
      serverName: 'airi-terminal',
      name: 'airi-terminal::desktop_click',
      toolName: 'desktop_click',
      exposure: 'router-only',
      inputSchema: { type: 'object', properties: {} },
    } as const
    const externalSearch = {
      serverName: 'filesystem',
      name: 'filesystem::search',
      toolName: 'search',
      exposure: 'router-only',
      inputSchema: { type: 'object', properties: {} },
    } as const
    vi.mocked(runtime.listTools).mockResolvedValue([bundledDesktopClick, externalSearch])

    const tools = await createMcpTools(runtime, {
      direct: [bundledComputerAct],
      proxy: 'explicit',
      proxyServers: ['filesystem'],
    })
    const list = tools.find(tool => tool.name === MCP_LIST_TOOL_NAME)!
    const call = tools.find(tool => tool.name === MCP_CALL_TOOL_NAME)!
    const computerAct = tools.find(tool => tool.name === 'computer_act')!

    expect(JSON.parse(String(await list.execute({ name: null }, { callId: 'list' })))).toEqual([externalSearch])
    expect(JSON.parse(String(await call.execute({ name: bundledDesktopClick.name, arguments: '{}' }, { callId: 'blocked' }))))
      .toMatchObject({ isError: true, dispatchOutcome: 'failed_before_dispatch' })
    expect(runtime.callTool).not.toHaveBeenCalled()

    await computerAct.execute({}, { callId: 'direct' })

    expect(runtime.callTool).toHaveBeenCalledExactlyOnceWith(
      { name: bundledComputerAct.name, arguments: {} },
      expect.objectContaining({ callId: 'direct' }),
    )
  })

  it('namespaces colliding direct tool names without changing unique entrypoints', async () => {
    const runtime = createRuntime()
    const tools = await createMcpTools(runtime, {
      direct: [
        {
          serverName: 'airi-terminal',
          name: 'airi-terminal::computer_observe',
          toolName: 'computer_observe',
          exposure: 'direct',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          serverName: 'first',
          name: 'first::search',
          toolName: 'search',
          exposure: 'direct',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          serverName: 'second',
          name: 'second::search',
          toolName: 'search',
          exposure: 'direct',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    })

    expect(tools.map(tool => tool.name)).toEqual([
      'computer_observe',
      'mcp__first__search',
      'mcp__second__search',
    ])

    await tools.find(tool => tool.name === 'mcp__second__search')?.execute({}, { callId: 'collision' })
    expect(runtime.callTool).toHaveBeenCalledWith(
      { name: 'second::search', arguments: {} },
      expect.objectContaining({ callId: 'collision' }),
    )
  })

  it('emits strict parameter objects', async () => {
    const tools = await createMcpTools(createRuntime(), { proxy: 'active' })
    for (const name of ['builtIn_mcpListTools', 'builtIn_mcpCallTool']) {
      const t = tools.find(entry => entry.name === name)
      expect(t, `missing tool: ${name}`).toBeDefined()
      expect(t?.inputSchema.schema.additionalProperties).toBe(false)
      expect(t?.strict).toBe(true)
    }
  })

  it('builtIn_mcpCallTool uses flat name+arguments schema', async () => {
    const tools = await createMcpTools(createRuntime(), { proxy: 'active' })
    const callTool = tools.find(entry => entry.name === 'builtIn_mcpCallTool')
    expect(callTool).toBeDefined()

    const props = (callTool!.inputSchema.schema as JsonSchema).properties!
    expect((props.name as JsonSchema).type).toBe('string')
    expect((props.arguments as JsonSchema).type).toBe('string')
  })

  it('describes Computer Use routing and Host-gated GUI use', async () => {
    const [listTools] = await createMcpTools(createRuntime(), { proxy: 'active' })
    expect(listTools.description).toContain('Do not call Terminal as a preflight')
    expect(listTools.description).toContain('Use Computer Use tools for games, browsers, and GUI tasks')
  })
})

describe('mcp cancellation', () => {
  const direct = [{ serverName: 'fixture', name: 'fixture::save', toolName: 'save', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] as const

  it('keeps a cancelled direct call out of the transport', async () => {
    const runtime = createRuntime()
    const [save] = await createMcpTools(runtime, { direct })
    const signal = AbortSignal.abort(new Error('Cancelled before dispatch.'))

    expect(JSON.parse(String(await save.execute({}, { callId: 'before', signal })))).toMatchObject({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
    })
    expect(runtime.callTool).not.toHaveBeenCalled()
  })

  it.each(['direct', 'proxy'])('leaves the outcome unknown when cancellation interrupts a %s call', async (route) => {
    const runtime = createRuntime()
    const controller = new AbortController()
    vi.mocked(runtime.callTool).mockImplementation(async () => {
      const error = new Error('Response lost.')
      controller.abort(error)
      throw error
    })
    const tools = await createMcpTools(runtime, { direct, proxy: 'active' })
    const name = route === 'direct' ? 'save' : MCP_CALL_TOOL_NAME
    const save = tools.find(tool => tool.name === name)!
    const input = route === 'direct' ? {} : { name: 'fixture::save', arguments: '{}' }

    expect(JSON.parse(String(await save.execute(input, { callId: 'during', signal: controller.signal })))).toMatchObject({
      dispatchOutcome: 'outcome_unknown',
      isError: true,
      content: [{ text: 'Response lost.' }],
    })
    expect(runtime.callTool).toHaveBeenCalledOnce()
  })

  it.each([
    { dispatchOutcome: 'response_received', structuredContent: { status: 'rejected' } },
    { dispatchOutcome: 'failed_before_dispatch', isError: true, structuredContent: { status: 'cancelled', pendingActionId: 'pending-1' } },
    { dispatchOutcome: 'outcome_unknown', isError: true, structuredContent: { status: 'unknown', doNotReplay: true, pendingActionId: 'pending-1' } },
  ] as const)('keeps the Host reply for $dispatchOutcome when cancellation races with it', async (reply) => {
    const runtime = createRuntime()
    const controller = new AbortController()
    vi.mocked(runtime.callTool).mockImplementation(async () => {
      controller.abort()
      return reply
    })
    const [save] = await createMcpTools(runtime, { direct })

    expect(JSON.parse(String(await save.execute({}, { callId: 'settled', signal: controller.signal })))).toEqual(reply)
    expect(runtime.callTool).toHaveBeenCalledOnce()
  })
})

describe('mcp discovery', () => {
  it('exposes only a Host-marked Terminal directly and preserves its runtime execution context', async () => {
    const runtime = createRuntime()
    const descriptors = [
      { serverName: 'owned', name: 'owned::terminal_exec', toolName: 'terminal_exec', exposure: 'direct', description: 'Configured Shell.', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } },
      { serverName: 'owned', name: 'owned::terminal_history', toolName: 'terminal_history', exposure: 'router-only', inputSchema: { type: 'object', properties: {} } },
      { serverName: 'owned', name: 'owned::desktop_capture', toolName: 'desktop_capture', exposure: 'disabled', inputSchema: { type: 'object', properties: {} } },
    ] satisfies Awaited<ReturnType<McpToolRuntime['listTools']>>
    vi.mocked(runtime.listTools).mockResolvedValue(descriptors)
    const tools = await createMcpTools(runtime, { direct: descriptors, proxy: 'active' })
    const terminal = tools.find(tool => tool.name === 'terminal_exec')!
    expect(terminal.strict).toBe(false)
    expect(terminal.inputSchema.schema).toEqual(descriptors[0].inputSchema)
    expect(runtime.listTools).not.toHaveBeenCalled()
    const options = { callId: 'direct-call', attribution: { sessionId: 's', turnId: 't' }, signal: new AbortController().signal }

    expect(tools.map(tool => tool.name)).toEqual(['builtIn_mcpListTools', 'builtIn_mcpCallTool', 'terminal_exec'])
    await terminal.execute({ command: 'fixture' }, options)
    expect(runtime.callTool).toHaveBeenCalledExactlyOnceWith({ name: 'owned::terminal_exec', arguments: { command: 'fixture' } }, options)
    const [list] = tools
    expect(JSON.parse(String(await list.execute({}, { callId: 'list' })))).not.toEqual(expect.arrayContaining([expect.objectContaining({ exposure: 'disabled' })]))
    expect(runtime.callTool).toHaveBeenCalledTimes(1)
  })

  it('retrieves a single current schema without guessing another tool', async () => {
    const runtime = createRuntime()
    const descriptors = [
      { serverName: 'fixture', name: 'fixture::a', toolName: 'a', inputSchema: { type: 'object', properties: { current: { type: 'number' } } } },
      { serverName: 'fixture', name: 'fixture::b', toolName: 'b', inputSchema: { type: 'object', properties: {} } },
    ]
    vi.mocked(runtime.listTools).mockResolvedValue(descriptors)
    const [list] = await createMcpTools(runtime, { proxy: 'active' })
    expect(JSON.parse(String(await list.execute({ name: 'fixture::a' }, { callId: 'exact' })))).toEqual([descriptors[0]])
    expect(runtime.listTools).toHaveBeenCalledExactlyOnceWith('fixture::a')
    expect(JSON.parse(String(await list.execute({ name: 'fixture::missing' }, { callId: 'missing' })))).toMatchObject({ isError: true })
    expect(runtime.callTool).not.toHaveBeenCalled()
  })

  it('accepts a null catalog selector and does not retry a direct call after a lost response', async () => {
    const runtime = createRuntime()
    const direct = [{ serverName: 'fixture', name: 'fixture::terminal_exec', toolName: 'terminal_exec', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] as const
    vi.mocked(runtime.listTools).mockResolvedValue([...direct])
    let effects = 0
    vi.mocked(runtime.callTool).mockImplementation(async () => {
      effects++
      throw new Error('Effect occurred, response lost.')
    })
    const [list, , terminal] = await createMcpTools(runtime, { direct, proxy: 'active' })
    expect(await list.inputSchema.validate!({ name: null })).toEqual({ value: { name: null } })
    expect(JSON.parse(String(await list.execute({ name: null }, { callId: 'catalog' })))).toEqual(await runtime.listTools())
    expect(JSON.parse(String(await terminal.execute({}, { callId: 'once' })))).toMatchObject({ isError: true, content: [{ text: 'Effect occurred, response lost.' }] })
    expect(runtime.callTool).toHaveBeenCalledOnce()
    expect(effects).toBe(1)
  })

  it('preserves Host unknown doNotReplay structured content for the model', async () => {
    const runtime = createRuntime()
    const direct = [{ serverName: 'airi-terminal', name: 'airi-terminal::computer_act', toolName: 'computer_act', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] as const
    vi.mocked(runtime.listTools).mockResolvedValue([...direct])
    vi.mocked(runtime.callTool).mockResolvedValue({
      isError: true,
      content: [{ type: 'text', text: 'The Computer Use action was dispatched before the failure. Its outcome is unknown. Check the current state before repeating it.' }],
      structuredContent: { status: 'unknown', doNotReplay: true, pendingActionId: 'pending-1' },
    })
    const tools = await createMcpTools(runtime, { direct })
    const computerAct = tools.find(tool => tool.name === 'computer_act')!

    expect(JSON.parse(String(await computerAct.execute({}, { callId: 'once' })))).toMatchObject({
      isError: true,
      structuredContent: { status: 'unknown', doNotReplay: true, pendingActionId: 'pending-1' },
    })
    expect(runtime.callTool).toHaveBeenCalledOnce()
  })

  it('registers direct and discovery tools without starting the catalog request', async () => {
    const runtime = createRuntime()
    vi.mocked(runtime.listTools).mockReturnValue(new Promise(() => {}))
    const direct = [{ serverName: 'fixture', name: 'fixture::terminal_exec', toolName: 'terminal_exec', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] as const

    const tools = await createMcpTools(runtime, { direct, proxy: 'active' })

    expect(tools.map(tool => tool.name)).toEqual(['builtIn_mcpListTools', 'builtIn_mcpCallTool', 'terminal_exec'])
    expect(runtime.listTools).not.toHaveBeenCalled()
    expect(runtime.callTool).not.toHaveBeenCalled()
  })

  it('advertises the connected tool index before the first model choice without dispatching an operation', async () => {
    const runtime = createRuntime()
    vi.mocked(runtime.listTools).mockResolvedValue([{
      serverName: 'fixture',
      name: 'fixture::terminal_exec',
      toolName: 'terminal_exec',
      inputSchema: { type: 'object', properties: {} },
    }])

    const [listTools] = await createMcpTools(runtime, { servers: ['fixture'], proxy: 'active' })

    expect(listTools.description).toContain('Servers at registration: ["fixture"]')
    expect(listTools.description).not.toContain('fixture::terminal_exec')
    expect(runtime.listTools).not.toHaveBeenCalled()
    expect(runtime.callTool).not.toHaveBeenCalled()

    vi.mocked(runtime.listTools).mockResolvedValue([])
    const result = await listTools.execute({}, { callId: 'list-current' })

    expect(result).toBe('No MCP tools are available. Do not retry discovery during this assistant turn.')
    expect(runtime.listTools).toHaveBeenCalledOnce()
    expect(runtime.callTool).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/2779
  // ROOT CAUSE:
  //
  // The default tool set exposed proxies backed by an unavailable MCP runtime.
  // We fixed this by leaving proxy registration to runtimes with an MCP transport.
  it('omits proxy tools without an MCP runtime (Issue #2779)', async () => {
    expect(await mcp()).toEqual([])
  })

  // https://github.com/moeru-ai/airi/issues/2779
  // ROOT CAUSE:
  //
  // An empty descriptor array gave the model no terminal discovery result.
  // We fixed this with an explicit message that asks the model to stop discovery.
  it('reports an empty catalog explicitly (Issue #2779)', async () => {
    const runtime = createRuntime()
    const [listTools] = await createMcpTools(runtime, { proxy: 'active' })

    const result = await listTools.execute({}, { callId: 'list-empty' })

    expect(result).toBe('No MCP tools are available. Do not retry discovery during this assistant turn.')
    expect(runtime.listTools).toHaveBeenCalledOnce()
  })

  // https://github.com/moeru-ai/airi/issues/2779
  // ROOT CAUSE:
  //
  // Discovery caught the transport error and returned an empty string.
  // We fixed this with an MCP error result that retains the failure reason.
  it('returns the discovery failure to the model (Issue #2779)', async () => {
    const runtime = createRuntime()
    vi.mocked(runtime.listTools).mockRejectedValue(new Error('MCP connection closed.'))
    const [listTools] = await createMcpTools(runtime, { proxy: 'active' })

    const result = await listTools.execute({}, { callId: 'list-failed' })

    expect(JSON.parse(String(result))).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'MCP tool discovery failed: MCP connection closed.' }],
    })
    expect(runtime.listTools).toHaveBeenCalledOnce()
  })

  // https://github.com/moeru-ai/airi/issues/2779
  // ROOT CAUSE:
  //
  // Only the result text told the model to stop discovery.
  // Each repeated call in a turn still reached runtime.listTools.
  // We fixed this by recording ended discoveries for each session, turn, and target.
  describe('ended discovery in one turn (Issue #2779)', () => {
    it.each([
      { outcome: 'an empty catalog', listTools: async () => [] },
      { outcome: 'a discovery error', listTools: async () => { throw new Error('MCP connection closed.') } },
    ])('does not repeat full-catalog discovery after $outcome', async ({ listTools }) => {
      const runtime = createRuntime()
      vi.mocked(runtime.listTools).mockImplementation(listTools)
      const [list] = await createMcpTools(runtime, { proxy: 'active' })

      const first = await list.execute({}, turnOptions('session-1', 'turn-1'))
      const repeated = await list.execute({ name: null }, turnOptions('session-1', 'turn-1'))

      expect(runtime.listTools).toHaveBeenCalledOnce()
      expect(first).not.toContain('already ended')
      expect(JSON.parse(String(repeated))).toEqual(endedDiscovery)
    })

    it.each([
      { outcome: 'an unavailable tool', listTools: async () => [] },
      { outcome: 'a discovery error', listTools: async () => { throw new Error('MCP connection closed.') } },
    ])('does not repeat an exact lookup after $outcome', async ({ listTools }) => {
      const runtime = createRuntime()
      vi.mocked(runtime.listTools).mockImplementation(listTools)
      const [list] = await createMcpTools(runtime, { proxy: 'active' })

      await list.execute({ name: 'fixture::a' }, turnOptions('session-1', 'turn-1'))
      const repeated = await list.execute({ name: 'fixture::a' }, turnOptions('session-1', 'turn-1'))

      expect(runtime.listTools).toHaveBeenCalledOnce()
      expect(JSON.parse(String(repeated))).toEqual(endedDiscovery)

      await list.execute({ name: 'fixture::b' }, turnOptions('session-1', 'turn-1'))
      await list.execute({}, turnOptions('session-1', 'turn-1'))

      expect(vi.mocked(runtime.listTools).mock.calls).toEqual([['fixture::a'], ['fixture::b'], [undefined]])
    })

    it('starts discovery again in a new turn', async () => {
      const runtime = createRuntime()
      const descriptors = [{ serverName: 'fixture', name: 'fixture::a', toolName: 'a', inputSchema: { type: 'object', properties: {} } }]
      vi.mocked(runtime.listTools).mockResolvedValueOnce([]).mockResolvedValue(descriptors)
      const [list] = await createMcpTools(runtime, { proxy: 'active' })

      await list.execute({}, turnOptions('session-1', 'turn-1'))
      const nextTurn = await list.execute({}, turnOptions('session-1', 'turn-2'))

      expect(JSON.parse(String(nextTurn))).toEqual(descriptors)
      expect(runtime.listTools).toHaveBeenCalledTimes(2)
    })

    it('isolates concurrent sessions that use the same turn ID', async () => {
      const runtime = createRuntime()
      const [list] = await createMcpTools(runtime, { proxy: 'active' })

      await Promise.all([
        list.execute({}, turnOptions('session-1', 'turn-1')),
        list.execute({}, turnOptions('session-2', 'turn-1')),
      ])
      expect(runtime.listTools).toHaveBeenCalledTimes(2)

      await list.execute({}, turnOptions('session-1', 'turn-1'))
      await list.execute({}, turnOptions('session-2', 'turn-1'))
      expect(runtime.listTools).toHaveBeenCalledTimes(2)
    })

    it('starts discovery again for a new tool set', async () => {
      const runtime = createRuntime()
      const [firstList] = await createMcpTools(runtime, { proxy: 'active' })
      const [secondList] = await createMcpTools(runtime, { proxy: 'active' })

      await firstList.execute({}, turnOptions('session-1', 'turn-1'))
      await secondList.execute({}, turnOptions('session-1', 'turn-1'))

      expect(runtime.listTools).toHaveBeenCalledTimes(2)
    })

    it('repeats a successful discovery in the same turn', async () => {
      const runtime = createRuntime()
      vi.mocked(runtime.listTools).mockResolvedValue([{ serverName: 'fixture', name: 'fixture::a', toolName: 'a', inputSchema: { type: 'object', properties: {} } }])
      const [list] = await createMcpTools(runtime, { proxy: 'active' })

      const first = await list.execute({}, turnOptions('session-1', 'turn-1'))
      const repeated = await list.execute({}, turnOptions('session-1', 'turn-1'))

      expect(repeated).toBe(first)
      expect(runtime.listTools).toHaveBeenCalledTimes(2)
    })

    it.each([
      { attribution: 'attribution', options: { callId: 'list' } },
      { attribution: 'a turn ID', options: turnOptions('session-1') },
    ])('does not block calls without $attribution', async ({ options }) => {
      const runtime = createRuntime()
      const [list] = await createMcpTools(runtime, { proxy: 'active' })

      await list.execute({}, options)
      const repeated = await list.execute({}, options)

      expect(repeated).toBe('No MCP tools are available. Do not retry discovery during this assistant turn.')
      expect(runtime.listTools).toHaveBeenCalledTimes(2)
    })

    it('forgets the oldest outcomes when many turns end discovery', async () => {
      const runtime = createRuntime()
      const [list] = await createMcpTools(runtime, { proxy: 'active' })
      const turnCount = 1000
      for (let turn = 0; turn < turnCount; turn++)
        await list.execute({}, turnOptions('session-1', `turn-${turn}`))
      vi.mocked(runtime.listTools).mockClear()

      await list.execute({}, turnOptions('session-1', `turn-${turnCount - 1}`))
      expect(runtime.listTools).not.toHaveBeenCalled()

      await list.execute({}, turnOptions('session-1', 'turn-0'))
      expect(runtime.listTools).toHaveBeenCalledOnce()
    })
  })

  it('retains available tool descriptors and proxies invocation', async () => {
    const runtime = createRuntime()
    const descriptors = [{
      serverName: 'memory',
      name: 'memory::read_graph',
      toolName: 'read_graph',
      description: 'Read the memory graph.',
      inputSchema: { type: 'object', properties: {} },
    }]
    vi.mocked(runtime.listTools).mockResolvedValue(descriptors)
    const [listTools, callTool] = await createMcpTools(runtime, { proxy: 'active' })

    expect(JSON.parse(String(await listTools.execute({}, { callId: 'list-success' })))).toEqual(descriptors)
    expect(JSON.parse(String(await callTool.execute({ name: 'memory::read_graph', arguments: '{}' }, { callId: 'call-success' }))))
      .toEqual({ content: [{ type: 'text', text: 'ok' }] })
    expect(runtime.callTool).toHaveBeenCalledWith({ name: 'memory::read_graph', arguments: {} }, expect.objectContaining({ callId: 'call-success' }))
  })

  it('retains invocation failures as MCP error results', async () => {
    const runtime = createRuntime()
    vi.mocked(runtime.listTools).mockResolvedValue([{ serverName: 'memory', name: 'memory::missing', toolName: 'missing', inputSchema: { type: 'object', properties: {} } }])
    vi.mocked(runtime.callTool).mockRejectedValue(new Error('Unknown tool.'))
    const [, callTool] = await createMcpTools(runtime, { proxy: 'active' })

    const result = await callTool.execute({ name: 'memory::missing', arguments: '{}' }, { callId: 'call-failed' })

    expect(JSON.parse(String(result))).toEqual({
      dispatchOutcome: 'outcome_unknown',
      isError: true,
      content: [{ type: 'text', text: 'Unknown tool.' }],
    })
  })

  it('marks malformed arguments as failed before dispatch', async () => {
    const runtime = createRuntime()
    const [, callTool] = await createMcpTools(runtime, { proxy: 'active' })

    const result = await callTool.execute({ name: 'memory::write', arguments: '{' }, { callId: 'invalid-arguments' })

    const parsed = JSON.parse(String(result)) as { content: Array<{ text: string }> }
    expect(parsed).toMatchObject({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text' }],
    })
    expect(parsed.content[0].text).toContain('JSON')
    expect(runtime.callTool).not.toHaveBeenCalled()
  })
})
