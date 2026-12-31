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

    expect(await bridge.getSystemSupplement?.('session-1')).toContain('严禁编造本地文件名')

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
    expect(classifyLocalTurnIntent('你好呀，今天过得怎么样')).toBe('chat')
    expect(classifyLocalTurnIntent('帮我查看 src/main 目录下的日志文件')).toBe('terminal')
    expect(classifyLocalTurnIntent('打开浏览器并点击保存按钮')).toBe('desktop')
    expect(classifyLocalTurnIntent('请只调用 terminal_exec，参数为 {"command":"Get-ChildItem"}')).toBe('terminal')
    expect(classifyLocalTurnIntent('请调用 computer_observe')).toBe('desktop')
    expect(classifyLocalTurnIntent('你来用Computer Use Mcp')).toBe('desktop')
    expect(classifyLocalTurnIntent('打开我的杀戮尖塔2，你来通关')).toBe('desktop')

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
    const cloudTools = bridge.selectToolsForTurn?.({ sessionId: 's1', userText: '你好', tools: allTools }) as typeof allTools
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

    expect(bridge.selectToolsForTurn?.({ sessionId: 's1', userText: '你好呀', tools: allTools })).toEqual([])
    const termTools = bridge.selectToolsForTurn?.({ sessionId: 's1', userText: '跑一下 pnpm test', tools: allTools, systemPrompt: 'AIRI runtime system prompt' }) as typeof allTools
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
    const deskTools = bridge.selectToolsForTurn?.({ sessionId: 's1', userText: '点击桌面按钮', tools: allTools }) as typeof allTools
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
    expect(supplement).toContain('严禁编造本地文件名')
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
      userText: '再帮我切到 AiriDemoDocs.exe 往下翻一页看看文档列表。',
      tools: allTools,
    }) as typeof allTools
    expect(navTools.map(t => t.function.name)).toEqual([
      'mcp::terminal_exec',
      'mcp::computer_observe',
      'mcp::computer_act',
      'mcp::computer_verify',
      'dual_path_read_evidence',
    ])
    expect(bridge.selectToolsForTurn?.({ sessionId: 's-nav', userText: '你好呀', tools: allTools })).toEqual([])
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
    expect(await bridge.getSystemSupplement?.('chat-only', '熬夜调了一晚上 bug 好累，陪我聊两句')).toBeUndefined()
    expect(bridge.shouldInjectLocalToolsetPrompt?.('chat-only', '熬夜调了一晚上 bug 好累，陪我聊两句')).toBe(false)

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
      preferenceStylePrompt: '说话简洁自然',
    })
    expect(await bridge.getSystemSupplement?.('chat-only', '今天好开心呀')).toBe('说话简洁自然')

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
    const termSupplement = await bridge.getSystemSupplement?.('chat-only', '帮我看下当前目录有哪些 ts 文件')
    expect(termSupplement).toContain('严禁编造本地文件名')
    expect(termSupplement).toContain('保持你原本自然、温暖的口吻')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('chat-only', '帮我看下当前目录有哪些 ts 文件')).toBe(true)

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
      naturalFactSummary: '当前任务状态（宿主整理）：任务正在推进中',
    })
    const activeSupplement = await bridge.getSystemSupplement?.('chat-only', '嗯然后呢')
    expect(activeSupplement).toContain('当前任务状态（宿主整理）：任务正在推进中')
    expect(activeSupplement).not.toContain('Goal: Check logs')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('chat-only', '嗯然后呢')).toBe(true)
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
      userText: '先无截图看桌面窗口再用终端列目录',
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

  it('routes everyday Chinese drive, MCP, system, and desktop queries after stripping timestamp prefixes', async () => {
    expect(classifyLocalTurnIntent('你能看我的e盘吗')).toBe('terminal')
    expect(classifyLocalTurnIntent('[2026-12-31 01:35] 你能看我的e盘吗')).toBe('terminal')
    expect(classifyLocalTurnIntent('你没挂mcp？')).toBe('terminal')
    expect(classifyLocalTurnIntent('看看显卡显存和运行进程')).toBe('terminal')
    expect(classifyLocalTurnIntent('帮我打开记事本')).toBe('desktop')
    expect(classifyLocalTurnIntent('你好呀')).toBe('chat')
    expect(classifyLocalTurnIntent('你是什么模型')).toBe('chat')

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
    const driveTools = bridge.selectToolsForTurn?.({ sessionId: 'drive-session', userText: '你能看我的e盘吗', tools }) as typeof tools
    const mcpTools = bridge.selectToolsForTurn?.({ sessionId: 'drive-session', userText: '你没挂mcp？', tools }) as typeof tools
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
      libraryPrompt: '[参考避坑] 列磁盘或大目录先看顶层: 建议 Get-ChildItem -LiteralPath \'E:\\\' -Force',
    })
    const bridge = createDualPathChatBridge(mock.deps)
    await bridge.resolveChatOverride?.('lib-session')

    const chatSupp = await bridge.getSystemSupplement?.('lib-session', '你好呀')
    expect(mock.getTaskState).toHaveBeenLastCalledWith({ sessionId: 'lib-session', userText: '你好呀', lane: 'chat' })
    expect(chatSupp).toBeUndefined()

    const termSupp = await bridge.getSystemSupplement?.('lib-session', '帮我看看E盘根目录')
    expect(mock.getTaskState).toHaveBeenLastCalledWith({ sessionId: 'lib-session', userText: '帮我看看E盘根目录', lane: 'terminal' })
    expect(termSupp).toContain('[参考避坑]')

    const tools = [
      { type: 'function' as const, function: { name: 'mcp__airi-terminal__terminal_exec', parameters: {} }, execute: async () => '' },
      { type: 'function' as const, function: { name: 'dual_path_library_lookup', parameters: {} }, execute: async () => '' },
    ]
    const defaultTermTools = bridge.selectToolsForTurn?.({ sessionId: 'lib-session', userText: '帮我看看E盘根目录', tools }) as typeof tools
    expect(defaultTermTools.map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    const explicitLibTools = bridge.selectToolsForTurn?.({ sessionId: 'lib-session', userText: '查一下避坑图书馆里的 PowerShell 规则', tools }) as typeof tools
    expect(explicitLibTools.map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec', 'dual_path_library_lookup'])
    expect(bridge.shouldInjectLocalToolsetPrompt?.('lib-session', '查一下图书馆')).toBe(true)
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
        goal: '看看 E 盘',
        completedFindings: [{ id: 'find-1', tool: 'terminal_exec', summary: 'listed E:\\', verified: false, recordedAt: '2026-12-30T18:00:00.000Z' }],
        failedAttempts: [],
        pendingObligations: [],
        userCorrections: [],
        updatedAt: '2026-12-30T18:00:00.000Z',
      },
      formattedSummary: 'Goal: 看看 E 盘',
      naturalFactSummary: '当前任务状态（宿主整理）：任务正在推进中',
      hasPendingWrite: false,
    })

    // Casual chat turn does NOT inherit tool state or tools
    expect(await bridge.getSystemSupplement?.('casual-after-ro', '你对什么感兴趣？')).toBeUndefined()
    expect(bridge.shouldInjectLocalToolsetPrompt?.('casual-after-ro', '你对什么感兴趣？')).toBe(false)
    expect(bridge.selectToolsForTurn?.({ sessionId: 'casual-after-ro', userText: '你对什么感兴趣？', tools })).toEqual([])

    // Explicit follow-up DOES carry naturalFactSummary and read_evidence
    const followUp = await bridge.getSystemSupplement?.('casual-after-ro', '嗯然后呢')
    expect(followUp).toContain('当前任务状态（宿主整理）：任务正在推进中')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('casual-after-ro', '嗯然后呢')).toBe(true)
    expect((bridge.selectToolsForTurn?.({ sessionId: 'casual-after-ro', userText: '嗯然后呢', tools }) as typeof tools).map(t => t.function.name)).toEqual(['dual_path_read_evidence'])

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
      naturalFactSummary: '目标 draft.md 仍有未决或未核验的写入记录',
      hasPendingWrite: true,
    })
    const locked = await bridge.getSystemSupplement?.('casual-after-ro', '你对什么感兴趣？')
    expect(locked).toContain('目标 draft.md 仍有未决或未核验的写入记录')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('casual-after-ro', '你对什么感兴趣？')).toBe(true)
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
    await bridge.getSystemSupplement?.('nudge-session', '你能够看我的磁盘吗')
    expect((bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: '你能够看我的磁盘吗', tools }) as typeof tools).map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    // Turn 2: explicit E drive check -> forbids claiming empty/unseen without tool call
    const t2Supp = await bridge.getSystemSupplement?.('nudge-session', '看看e盘，你有什么感兴趣的')
    expect(t2Supp).toContain('禁止不调工具就口头说“没看到”或“没有文件”')
    expect((bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: '看看e盘，你有什么感兴趣的', tools }) as typeof tools).map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    // Turn 3: action nudge "你可以先查" inherits terminal lane
    await bridge.getSystemSupplement?.('nudge-session', '你可以先查')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('nudge-session', '你可以先查')).toBe(true)
    expect((bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: '你可以先查', tools }) as typeof tools).map(t => t.function.name)).toEqual(['mcp__airi-terminal__terminal_exec'])

    // Turn 4: pure casual chat resets tool lane
    expect(await bridge.getSystemSupplement?.('nudge-session', '你对什么感兴趣？')).toBeUndefined()
    expect(bridge.shouldInjectLocalToolsetPrompt?.('nudge-session', '你对什么感兴趣？')).toBe(false)
    expect(bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: '你对什么感兴趣？', tools })).toEqual([])

    // Turn 5: "看看" with no prior tool lane stays pure chat
    expect(await bridge.getSystemSupplement?.('nudge-session', '周末去看看电影吧')).toBeUndefined()
    expect(bridge.selectToolsForTurn?.({ sessionId: 'nudge-session', userText: '周末去看看电影吧', tools })).toEqual([])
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
        goal: '打开我的杀戮尖塔2，你来通关',
        completedFindings: [],
        failedAttempts: [],
        pendingObligations: [{ id: 'ob-1', kind: 'target_mutation', description: 'Verify launch', status: 'open', createdAt: '2026-12-31T07:55:00.000Z' }],
        userCorrections: [],
        updatedAt: '2026-12-31T07:55:00.000Z',
      },
      formattedSummary: 'Goal: 打开我的杀戮尖塔2，你来通关',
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
    await bridge.getSystemSupplement?.('restarted-desktop-session', '控制权完全交给你了，开始吧')
    const selected = bridge.selectToolsForTurn?.({
      sessionId: 'restarted-desktop-session',
      userText: '控制权完全交给你了，开始吧',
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
      projectIndexPrompt: '## 可按需激活的项目档案（Skill 索引）\n- `proj-alpha`（Alpha）',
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

    const supplement = await bridge.getSystemSupplement?.('project-index-session', '你好呀')
    expect(supplement).toContain('proj-alpha')
    expect(bridge.shouldInjectLocalToolsetPrompt?.('project-index-session', '你好呀')).toBe(true)

    const selected = bridge.selectToolsForTurn?.({
      sessionId: 'project-index-session',
      userText: '你好呀',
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
