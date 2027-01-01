import type { CompletionCheck } from '@proj-airi/core-agent'

import type {
  DualPathDelegateOnceResponse,
  DualPathEnsureLocalChatEndpointResponse,
  DualPathGetTaskStateResponse,
} from '../../../shared/eventa/dual-path'

import { describe, expect, it, vi } from 'vitest'

import { classifyLocalTurnIntent, createDualPathChatBridge } from './dual-path-chat-bridge'

function createMockDeps() {
  const ensureLocalChatEndpoint = vi.fn<() => Promise<DualPathEnsureLocalChatEndpointResponse>>(async () => ({
    enabled: false,
    activePath: 'closed-api',
    enablePrefAdapter: false,
  }))
  const getTaskState = vi.fn<() => Promise<DualPathGetTaskStateResponse>>(async () => ({
    taskState: {
      userCorrections: [],
      completedFindings: [],
      failedAttempts: [],
      pendingObligations: [],
      updatedAt: '2026-12-25T16:00:00.000Z',
    },
    formattedSummary: '',
  }))
  const checkCompletion = vi.fn<() => Promise<CompletionCheck>>(async () => ({ status: 'pass' }))
  const delegateOnce = vi.fn<() => Promise<DualPathDelegateOnceResponse>>(async () => ({
    ok: true,
    activePath: 'open-local',
    accepted: true,
    advice: { adviceText: 'Verify the file exists first.' },
  }))
  const resolveRequestId = vi.fn(() => 'req-123')
  const warn = vi.fn()

  return {
    deps: {
      ensureLocalChatEndpoint,
      getTaskState,
      checkCompletion,
      delegateOnce,
      resolveRequestId,
      warn,
    },
    ensureLocalChatEndpoint,
    getTaskState,
    checkCompletion,
    delegateOnce,
    resolveRequestId,
    warn,
  }
}

describe('createDualPathChatBridge', () => {
  it('resolveChatOverride returns local chat-completions provider with optional pref header', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088/',
      modelId: 'qwen2.5-3b-l4-merged',
      enablePrefAdapter: true,
    })

    const bridge = createDualPathChatBridge(mock.deps)
    const override = await bridge.resolveChatOverride?.('session-1')
    expect(override).toBeDefined()
    expect(override?.providerId).toBe('airi-open-local')
    expect(override?.model).toBe('qwen2.5-3b-l4-merged')
    expect(override?.chatProvider.generation('qwen2.5-3b-l4-merged')).toMatchObject({
      protocol: 'chat-completions',
      model: expect.any(Function),
      config: {
        baseURL: 'http://127.0.0.1:8088/v1/',
        apiKey: 'local-open-model',
        model: 'qwen2.5-3b-l4-merged',
        headers: { 'X-Airi-Enable-Pref': 'true' },
      },
    })

    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'qwen2.5-3b-l4-merged',
      enablePrefAdapter: false,
    })
    const noPref = await bridge.resolveChatOverride?.('session-1')
    const generated = noPref?.chatProvider.generation('qwen2.5-3b-l4-merged')
    expect(generated?.config).not.toHaveProperty('headers')
  })

  it('resolveChatOverride returns undefined on disabled endpoint or error without throwing', async () => {
    const mock = createMockDeps()
    const bridge = createDualPathChatBridge(mock.deps)

    expect(await bridge.resolveChatOverride?.('session-1')).toBeUndefined()

    mock.ensureLocalChatEndpoint.mockRejectedValueOnce(new Error('GPU server offline'))
    expect(await bridge.resolveChatOverride?.('session-1')).toBeUndefined()
    expect(mock.warn).toHaveBeenCalledOnce()
  })

  it('getSystemSupplement joins non-empty formattedSummary and preferenceStylePrompt and handles errors', async () => {
    const mock = createMockDeps()
    const bridge = createDualPathChatBridge(mock.deps)

    expect(await bridge.getSystemSupplement?.('session-1')).toContain('Never fabricate local filenames')

    mock.getTaskState.mockResolvedValueOnce({
      taskState: {
        goal: 'Ship feature',
        userCorrections: [],
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        updatedAt: '2026-12-25T16:00:00.000Z',
      },
      formattedSummary: '  Goal: Ship feature  ',
      preferenceStylePrompt: '  Be direct.  ',
    })
    expect(await bridge.getSystemSupplement?.('session-1')).toContain('Goal: Ship feature\n\nBe direct.')

    mock.getTaskState.mockRejectedValueOnce(new Error('IPC failure'))
    expect(await bridge.getSystemSupplement?.('session-1')).toBeUndefined()
    expect(mock.warn).toHaveBeenCalled()
  })

  it('checkCompletion passes requestId/attribution and falls back to pass when missing or failing', async () => {
    const mock = createMockDeps()
    const bridge = createDualPathChatBridge(mock.deps)

    mock.checkCompletion.mockResolvedValueOnce({ status: 'incomplete', remaining: 1, text: 'Verify mutation.' })
    await expect(bridge.checkCompletion?.({ sessionId: 'sess-1', turnId: 'turn-1' })).resolves.toEqual({
      status: 'incomplete',
      remaining: 1,
      text: 'Verify mutation.',
    })
    expect(mock.checkCompletion).toHaveBeenCalledWith({
      requestId: 'req-123',
      attribution: { sessionId: 'sess-1', turnId: 'turn-1' },
    })

    mock.resolveRequestId.mockReturnValueOnce(undefined as unknown as string)
    await expect(bridge.checkCompletion?.({ sessionId: 'sess-1', turnId: 'turn-2' })).resolves.toEqual({ status: 'pass' })
    expect(mock.checkCompletion).toHaveBeenCalledTimes(1)

    mock.checkCompletion.mockRejectedValueOnce(new Error('check failed'))
    await expect(bridge.checkCompletion?.({ sessionId: 'sess-1', turnId: 'turn-3' })).resolves.toEqual({ status: 'pass' })
    expect(mock.warn).toHaveBeenCalled()
  })

  it('onReplanNeeded returns adviceText only when ok && accepted and handles errors', async () => {
    const mock = createMockDeps()
    const bridge = createDualPathChatBridge(mock.deps)

    const advice = await bridge.onReplanNeeded?.({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      completedSteps: 4,
      lastProgress: 1,
      blockers: ['timeout', 'permission denied'],
    })
    expect(advice).toBe('Verify the file exists first.')
    expect(mock.delegateOnce).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-123',
      attribution: { sessionId: 'sess-1', turnId: 'turn-1' },
      scope: 'stall_replan',
      allowExternalEgress: true,
    }))

    mock.delegateOnce.mockResolvedValueOnce({
      ok: true,
      activePath: 'open-local',
      accepted: false,
      advice: { adviceText: 'Untrusted advice' },
    })
    expect(await bridge.onReplanNeeded?.({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      completedSteps: 5,
      lastProgress: 1,
      blockers: ['rejected'],
    })).toBeUndefined()

    mock.delegateOnce.mockRejectedValueOnce(new Error('network error'))
    expect(await bridge.onReplanNeeded?.({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      completedSteps: 6,
      lastProgress: 1,
      blockers: ['net'],
    })).toBeUndefined()
    expect(mock.warn).toHaveBeenCalled()
  })

  it('prunes tools and enables compact prompt strictly when local brain compact mode is active', async () => {
    expect(classifyLocalTurnIntent('Hey there, how was your day?')).toBe('chat')
    expect(classifyLocalTurnIntent('Check the log files under src/main')).toBe('terminal')
    expect(classifyLocalTurnIntent('Open the browser and click the save button')).toBe('desktop')
    expect(classifyLocalTurnIntent('Call terminal_exec only, with arguments {"command":"Get-ChildItem"}')).toBe('terminal')
    expect(classifyLocalTurnIntent('Call computer_observe')).toBe('desktop')
    expect(classifyLocalTurnIntent('You use the Computer Use Mcp')).toBe('desktop')
    expect(classifyLocalTurnIntent('Open my Slay the Spire 2 and beat the game')).toBe('desktop')

    const mock = createMockDeps()
    const recordPromptContext = vi.fn(async () => ({ ok: true }))
    const bridge = createDualPathChatBridge({ ...mock.deps, recordPromptContext })
    const allTools = [
      {
        type: 'function' as const,
        function: {
          name: 'mcp::terminal_exec',
          description: 'Run command text inside the configured local Shell. '.repeat(8),
          parameters: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: {
              call_summary: { type: 'string', description: 'Write this first. A very long duplicated boilerplate label explanation that wastes tokens on every single tool definition in local mode.' },
              call_icon: { type: 'array', items: { type: 'string' }, description: 'Write this second. Up to three Tabler icon names with a very long duplicated boilerplate description.' },
              command: { type: 'string', description: 'Command text interpreted by the configured Shell' },
            },
            required: ['call_summary', 'call_icon', 'command'],
          },
        },
        execute: async () => '',
      },
      { type: 'function' as const, function: { name: 'mcp::computer_observe', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp::computer_act', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_decide', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_read_evidence', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'memory_search', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'draw_card', parameters: {} }, execute: async () => '' },
    ]

    // Cloud mode: zero pruning and untouched descriptions.
    expect(bridge.shouldUseCompactLocalPrompt?.('s1')).toBe(false)
    const cloudTools = bridge.selectToolsForTurn?.({ sessionId: 's1', userText: 'hi', tools: allTools }) as typeof allTools
    expect(cloudTools).toHaveLength(7)
    expect(cloudTools[0].function.description?.length).toBeGreaterThan(200)
    expect(recordPromptContext).not.toHaveBeenCalled()

    // Enable local brain compact mode.
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    await bridge.resolveChatOverride?.('s1')
    expect(bridge.shouldUseCompactLocalPrompt?.('s1')).toBe(true)

    expect(bridge.selectToolsForTurn?.({ sessionId: 's1', userText: 'hello there', tools: allTools })).toEqual([])
    const termTools = bridge.selectToolsForTurn?.({ sessionId: 's1', userText: 'run pnpm test', tools: allTools, systemPrompt: 'AIRI runtime system prompt' }) as typeof allTools
    expect(termTools.map(t => t.function.name)).toEqual(['mcp::terminal_exec', 'dual_path_read_evidence'])
    expect(termTools.some(t => t.function.name === 'dual_path_decide')).toBe(false)
    expect(termTools[0].function.description!.length).toBeLessThanOrEqual(161)
    expect(termTools[0].function.parameters).not.toHaveProperty('$schema')
    const termProps = termTools[0].function.parameters as { properties: Record<string, { description: string }>, required: string[] }
    expect(termProps.properties.call_summary.description).toBe('Short label for this call.')
    expect(termProps.properties.call_icon.description).toBe('1-3 Tabler icon names.')
    expect(termProps.required).toEqual(['call_summary', 'call_icon', 'command'])
    expect(recordPromptContext).toHaveBeenCalledWith({
      sessionId: 's1',
      systemPrompt: 'AIRI runtime system prompt',
      tools: [
        {
          type: 'function',
          function: {
            name: 'mcp::terminal_exec',
            description: termTools[0].function.description,
            parameters: termTools[0].function.parameters,
          },
        },
        { type: 'function', function: { name: 'dual_path_read_evidence', parameters: {} } },
      ],
    })
    const deskTools = bridge.selectToolsForTurn?.({ sessionId: 's1', userText: 'click the desktop button', tools: allTools }) as typeof allTools
    expect(deskTools.some(t => t.function.name === 'dual_path_decide')).toBe(false)
    expect(deskTools.map(t => t.function.name)).toEqual([
      'mcp::terminal_exec',
      'mcp::computer_observe',
      'mcp::computer_act',
      'dual_path_read_evidence',
    ])

    // Anti-hallucination rule is included even when taskState is empty.
    mock.getTaskState.mockResolvedValueOnce({
      taskState: { goal: '', completedFindings: [], failedAttempts: [], pendingObligations: [], userCorrections: [], updatedAt: '2026-12-25T16:00:00.000Z' },
      formattedSummary: '',
    })
    const supplement = await bridge.getSystemSupplement?.('s1')
    expect(supplement).toContain('Never fabricate local filenames')
  })

  it('retains desktop tools for natural Chinese navigation phrases and omits dual_path_delegate when disabled', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
      externalDelegationEnabled: false,
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('s-nav')
    const allTools = [
      { type: 'function' as const, function: { name: 'mcp::terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp::computer_observe', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp::computer_act', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp::computer_verify', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_delegate', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_read_evidence', parameters: {} }, execute: async () => '' },
    ]

    const navTools = bridge.selectToolsForTurn?.({
      sessionId: 's-nav',
      userText: 'Switch to AiriDemoDocs.exe and page down to see the doc list.',
      tools: allTools,
    }) as typeof allTools
    expect(navTools.map(t => t.function.name)).toEqual([
      'mcp::terminal_exec',
      'mcp::computer_observe',
      'mcp::computer_act',
      'mcp::computer_verify',
      'dual_path_read_evidence',
    ])
    expect(bridge.selectToolsForTurn?.({ sessionId: 's-nav', userText: 'hello there', tools: allTools })).toEqual([])
  })

  it('keeps pure casual chat free of engineering rules when no task is active, while keeping tool turns strictly grounded', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('chat-only')

    // 1. Pure casual/emotional chat with no active task state -> no engineering boilerplate!
    mock.getTaskState.mockResolvedValueOnce({
      taskState: {
        userCorrections: [],
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        updatedAt: '2026-12-29T07:00:00.000Z',
      },
      formattedSummary: '',
    })
    expect(await bridge.getSystemSupplement?.('chat-only', 'Stayed up all night debugging, so tired — keep me company for a bit')).toBeUndefined()
    expect(bridge.shouldInjectLocalToolsetPrompt?.('chat-only', 'Stayed up all night debugging, so tired — keep me company for a bit')).toBe(false)

    // With preferenceStylePrompt set, only preferenceStylePrompt survives on pure chat.
    mock.getTaskState.mockResolvedValueOnce({
      taskState: {
        userCorrections: [],
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        updatedAt: '2026-12-29T07:00:00.000Z',
      },
      formattedSummary: '',
      preferenceStylePrompt: 'Speak concisely and naturally',
    })
    expect(await bridge.getSystemSupplement?.('chat-only', 'I\'m so happy today')).toBe('Speak concisely and naturally')

    // 2. Tool intent still enforces NO_TOOL_GROUNDING_RULE and local toolset prompt!
    mock.getTaskState.mockResolvedValueOnce({
      taskState: {
        userCorrections: [],
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        updatedAt: '2026-12-29T07:00:00.000Z',
      },
      formattedSummary: '',
    })
    const termSupplement = await bridge.getSystemSupplement?.('chat-only', 'Check which ts files are in the current directory')
    expect(termSupplement).toContain('Never fabricate local filenames')
    expect(termSupplement).toContain('Keep your original natural, warm tone')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('chat-only', 'Check which ts files are in the current directory')).toBe(true)

    // 3. Active task state prefers naturalFactSummary on follow-up chat.
    mock.getTaskState.mockResolvedValueOnce({
      taskState: {
        goal: 'Check logs',
        userCorrections: [],
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        updatedAt: '2026-12-29T07:00:00.000Z',
      },
      formattedSummary: 'Goal: Check logs',
      naturalFactSummary: 'Current task status (host-curated): Task is in progress',
    })
    const activeSupplement = await bridge.getSystemSupplement?.('chat-only', 'um, and then what?')
    expect(activeSupplement).toContain('Current task status (host-curated): Task is in progress')
    expect(activeSupplement).not.toContain('Goal: Check logs')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('chat-only', 'um, and then what?')).toBe(true)
  })

  it('serializes Proxy-wrapped tool schemas into plain structuredClone-safe JSON before calling recordPromptContext', async () => {
    const mock = createMockDeps()
    const recordPromptContext = vi.fn(async (payload: unknown) => {
      // Simulate Electron IPC structuredClone, which throws DataCloneError on Proxy objects.
      return structuredClone(payload)
    })
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    const bridge = createDualPathChatBridge({
      ...mock.deps,
      recordPromptContext,
    })
    await bridge.resolveChatOverride?.('proxy-session')

    const sixToolNames = [
      'terminal_exec',
      'computer_observe',
      'computer_act',
      'computer_verify',
      'dual_path_delegate',
      'dual_path_read_evidence',
    ]
    const proxyTools = sixToolNames.map(name => ({
      type: 'function' as const,
      execute: async () => 'ok',
      function: {
        name,
        description: `Tool ${name}`,
        parameters: new Proxy({ type: 'object', properties: { flag: { type: 'boolean' } } }, {}),
      },
    }))

    const selected = bridge.selectToolsForTurn?.({
      sessionId: 'proxy-session',
      userText: 'Observe the desktop window without a screenshot first, then list the directory with the terminal',
      systemPrompt: 'Real 6-tool runtime prompt',
      tools: proxyTools,
    })
    expect(selected).toHaveLength(6)
    expect(recordPromptContext).toHaveBeenCalledTimes(1)
    const sent = recordPromptContext.mock.calls[0]?.[0] as { systemPrompt?: string, tools?: Array<Record<string, unknown>> }
    expect(sent.systemPrompt).toBe('Real 6-tool runtime prompt')
    expect(sent.tools).toHaveLength(6)
    expect(() => structuredClone(sent)).not.toThrow()
  })

  it('routes everyday drive, MCP, system, and desktop queries after stripping timestamp prefixes', async () => {
    expect(classifyLocalTurnIntent('Can you see my E drive?')).toBe('terminal')
    expect(classifyLocalTurnIntent('[2026-12-31 01:35] Can you see my E drive?')).toBe('terminal')
    expect(classifyLocalTurnIntent('Is the MCP not attached?')).toBe('terminal')
    expect(classifyLocalTurnIntent('Check GPU VRAM and running processes')).toBe('terminal')
    expect(classifyLocalTurnIntent('Open Notepad for me')).toBe('desktop')
    expect(classifyLocalTurnIntent('hello there')).toBe('chat')
    expect(classifyLocalTurnIntent('what model are you')).toBe('chat')

    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('drive-session')
    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__computer_observe', parameters: {} }, execute: async () => '' },
    ]
    const driveTools = bridge.selectToolsForTurn?.({ sessionId: 'drive-session', userText: 'Can you see my E drive?', tools }) as typeof tools
    const mcpTools = bridge.selectToolsForTurn?.({ sessionId: 'drive-session', userText: 'Is the MCP not attached?', tools }) as typeof tools
    expect(driveTools.map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])
    expect(mcpTools.map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])
  })

  it('forwards userText and lane to getTaskState, injects libraryPrompt only on tool turns, and exposes lookup tool on explicit request', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    mock.getTaskState.mockResolvedValue({
      taskState: {
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        userCorrections: [],
        updatedAt: '2026-12-30T17:50:00.000Z',
      },
      formattedSummary: '',
      libraryPrompt: '[Pitfall reference] List the top level of drives or large directories first: Do Get-ChildItem -LiteralPath \'E:\\\' -Force',
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('lib-session')

    const chatSupp = await bridge.getSystemSupplement?.('lib-session', 'hello there')
    expect(mock.getTaskState).toHaveBeenLastCalledWith({ sessionId: 'lib-session', userText: 'hello there', lane: 'chat' })
    expect(chatSupp).toBeUndefined()

    const termSupp = await bridge.getSystemSupplement?.('lib-session', 'Look at the E drive root')
    expect(mock.getTaskState).toHaveBeenLastCalledWith({ sessionId: 'lib-session', userText: 'Look at the E drive root', lane: 'terminal' })
    expect(termSupp).toContain('[Pitfall reference]')

    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_library_lookup', parameters: {} }, execute: async () => '' },
    ]
    const defaultTermTools = bridge.selectToolsForTurn?.({ sessionId: 'lib-session', userText: 'Look at the E drive root', tools }) as typeof tools
    expect(defaultTermTools.map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    const explicitLibTools = bridge.selectToolsForTurn?.({ sessionId: 'lib-session', userText: 'Look up the pitfall library\'s PowerShell rule', tools }) as typeof tools
    expect(explicitLibTools.map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec', 'dual_path_library_lookup'])
    expect(bridge.shouldInjectLocalToolsetPrompt?.('lib-session', 'Look up the library')).toBe(true)
  })

  it('isolates pure casual chat from completed read-only findings while preserving follow-ups and pending write locks', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('casual-after-ro')

    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_read_evidence', parameters: {} }, execute: async () => '' },
    ]

    // Completed read-only finding, no open obligations, no pending write lock
    mock.getTaskState.mockResolvedValue({
      taskState: {
        goal: 'Check the E drive',
        completedFindings: [{ id: 'find-1', tool: 'terminal_exec', summary: 'listed E:\\', verified: false, recordedAt: '2026-12-30T18:00:00.000Z' }],
        failedAttempts: [],
        pendingObligations: [],
        userCorrections: [],
        updatedAt: '2026-12-30T18:00:00.000Z',
      },
      formattedSummary: 'Goal: Check the E drive',
      naturalFactSummary: 'Current task status (host-curated): Task is in progress',
      hasPendingWrite: false,
    })

    // Casual chat turn does NOT inherit tool state or tools
    expect(await bridge.getSystemSupplement?.('casual-after-ro', 'What are you interested in?')).toBeUndefined()
    expect(bridge.shouldInjectLocalToolsetPrompt?.('casual-after-ro', 'What are you interested in?')).toBe(false)
    expect(bridge.selectToolsForTurn?.({ sessionId: 'casual-after-ro', userText: 'What are you interested in?', tools })).toEqual([])

    // Explicit follow-up DOES carry naturalFactSummary and read_evidence
    const followUp = await bridge.getSystemSupplement?.('casual-after-ro', 'um, and then what?')
    expect(followUp).toContain('Current task status (host-curated): Task is in progress')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('casual-after-ro', 'um, and then what?')).toBe(true)
    expect((bridge.selectToolsForTurn?.({ sessionId: 'casual-after-ro', userText: 'um, and then what?', tools }) as typeof tools).map(t => t.function.name)).toEqual(['dual_path_read_evidence'])

    // Active pending write lock STILL carries onto chat turns
    mock.getTaskState.mockResolvedValueOnce({
      taskState: {
        goal: 'Save draft',
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        userCorrections: [],
        updatedAt: '2026-12-30T18:00:00.000Z',
      },
      formattedSummary: 'pending write',
      naturalFactSummary: 'Target draft.md still has an unresolved or unverified write record',
      hasPendingWrite: true,
    })
    const locked = await bridge.getSystemSupplement?.('casual-after-ro', 'What are you interested in?')
    expect(locked).toContain('Target draft.md still has an unresolved or unverified write record')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('casual-after-ro', 'What are you interested in?')).toBe(true)
  })

  it('demands calling tools before claiming empty/unseen and retains the tool lane on action nudges', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    mock.getTaskState.mockResolvedValue({
      taskState: {
        goal: 'hi',
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        userCorrections: [],
        updatedAt: '2026-12-30T18:10:00.000Z',
      },
      formattedSummary: '',
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('nudge-session')

    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__computer_observe', parameters: {} }, execute: async () => '' },
    ]

    // Turn 1: disk capability question -> terminal lane
    await bridge.getSystemSupplement?.('nudge-session', 'Can you check my disk?')
    expect((bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: 'Can you check my disk?', tools }) as typeof tools).map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    // Turn 2: explicit E drive check -> forbids claiming empty/unseen without tool call
    const t2Supp = await bridge.getSystemSupplement?.('nudge-session', 'Look at the E drive, what interests you?')
    expect(t2Supp).toContain('without calling a tool is forbidden')
    expect((bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: 'Look at the E drive, what interests you?', tools }) as typeof tools).map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    // Turn 3: action nudge "you can check first" inherits terminal lane
    await bridge.getSystemSupplement?.('nudge-session', 'you can check first')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('nudge-session', 'you can check first')).toBe(true)
    expect((bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: 'you can check first', tools }) as typeof tools).map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    // Turn 4: pure casual chat resets tool lane
    expect(await bridge.getSystemSupplement?.('nudge-session', 'What are you interested in?')).toBeUndefined()
    expect(bridge.shouldInjectLocalToolsetPrompt?.('nudge-session', 'What are you interested in?')).toBe(false)
    expect(bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: 'What are you interested in?', tools })).toEqual([])

    // Turn 5: casual look request with no prior tool lane stays pure chat
    expect(await bridge.getSystemSupplement?.('nudge-session', 'Let\'s go watch a movie this weekend')).toBeUndefined()
    expect(bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: 'Let\'s go watch a movie this weekend', tools })).toEqual([])
  })

  it('hydrates desktop tool lane from persisted taskState.goal after restart so delegation/open-task turns keep computer_observe', async () => {
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    mock.getTaskState.mockResolvedValue({
      taskState: {
        goal: 'Open my Slay the Spire 2 and beat the game',
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [{ id: 'ob-1', kind: 'target_mutation', description: 'Verify launch', status: 'open', createdAt: '2026-12-31T07:55:00.000Z' }],
        userCorrections: [],
        updatedAt: '2026-12-31T07:55:00.000Z',
      },
      formattedSummary: 'Goal: Open my Slay the Spire 2 and beat the game',
      hasPendingWrite: false,
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('restarted-desktop-session')

    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__computer_observe', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__computer_act', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_read_evidence', parameters: {} }, execute: async () => '' },
    ]

    // Fresh bridge (simulating app restart): user grants control without repeating "desktop"
    await bridge.getSystemSupplement?.('restarted-desktop-session', 'I\'m handing control entirely over to you, go ahead')
    const selected = bridge.selectToolsForTurn?.({
      sessionId: 'restarted-desktop-session',
      userText: 'I\'m handing control entirely over to you, go ahead',
      tools,
    }) as typeof tools
    expect(selected.map(t => t.function.name)).toContain('mcp__airi-terminal__computer_observe')
    expect(selected.map(t => t.function.name)).toContain('mcp__airi-terminal__computer_act')
    expect(selected.map(t => t.function.name)).toContain('mcp__airi-terminal__terminal_exec')
  })

  it('injects Skill-style projectIndexPrompt, exposes dual_path_project_activate, and forwards compacted slices', async () => {
    const ingestProjectSlice = vi.fn(async () => ({
      ok: true,
      updatedProjectIds: ['proj-alpha'],
      coupledEdgesAdded: 0,
    }))
    const mock = createMockDeps()
    mock.ensureLocalChatEndpoint.mockResolvedValueOnce({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:8088',
      modelId: 'gguf-q4-local',
      enablePrefAdapter: false,
      compactLocalContext: true,
    })
    mock.getTaskState.mockResolvedValue({
      taskState: {
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [],
        userCorrections: [],
        updatedAt: '2026-12-31T08:00:00.000Z',
      },
      formattedSummary: '',
      projectIndexPrompt: '## Project dossiers available on demand (Skill index)\n- `proj-alpha` (Alpha)',
      hasPendingWrite: false,
    })
    const bridge = createDualPathChatBridge({
      ...mock.deps,
      ingestProjectSlice,
    })
    await bridge.resolveChatOverride?.('project-index-session')

    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_project_activate', parameters: {} }, execute: async () => '' },
    ]

    const supplement = await bridge.getSystemSupplement?.('project-index-session', 'hello there')
    expect(supplement).toContain('proj-alpha')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('project-index-session', 'hello there')).toBe(true)

    const selected = bridge.selectToolsForTurn?.({
      sessionId: 'project-index-session',
      userText: 'hello there',
      tools,
    }) as typeof tools
    expect(selected.map(t => t.function.name)).toEqual(['dual_path_project_activate'])

    await bridge.onLocalContextCompacted?.({
      sessionId: 'project-index-session',
      slices: [{ role: 'tool', toolName: 'terminal_exec', text: 'echo ok', evidenceId: 'ev-7' }],
    })
    expect(ingestProjectSlice).toHaveBeenCalledWith({
      sessionId: 'project-index-session',
      slices: [{ role: 'tool', toolName: 'terminal_exec', text: 'echo ok', evidenceId: 'ev-7' }],
    })
  })
})
