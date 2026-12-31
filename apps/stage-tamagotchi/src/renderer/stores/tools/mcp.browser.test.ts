import type { ExecutableTool } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'

import type { ElectronMcpCallToolResult, ElectronMcpConfigText, ElectronMcpToolDescriptor } from '../../../shared/eventa'

import { PiniaColada } from '@pinia/colada'
import { streamFrom } from '@proj-airi/core-agent'
import { useElectronEventaContext } from '@proj-airi/electron-vueuse'
import { setupSynced, usePiniaSynced } from '@proj-airi/stage-ui/libs/pinia/setup-synced'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useLlmToolsetPromptsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/toolset-prompts'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { MCP_AGENT_EXECUTION_PROMPT } from '@proj-airi/stage-ui/tools/mcp'
import { createPinia, disposePinia } from 'pinia'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, effectScope, h } from 'vue'
import { createI18n } from 'vue-i18n'

import McpSettings from '../../pages/settings/modules/mcp.vue'

import { electronMcpToolsChanged } from '../../../shared/eventa'
import { resolveToolExposure, useMcpToolCatalog } from '../../pages/settings/modules/mcp-tool-catalog'
import { useTamagotchiMcpToolsStore } from './mcp'

const invokeMocks = vi.hoisted(() => ({
  callMcpTool: vi.fn(async (): Promise<ElectronMcpCallToolResult> => ({
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  })),
  applyAndRestart: vi.fn(),
  readConfig: vi.fn<() => Promise<Pick<ElectronMcpConfigText, 'text'>>>(),
  writeConfig: vi.fn<(config: Pick<ElectronMcpConfigText, 'text'>) => Promise<Pick<ElectronMcpConfigText, 'text'>>>(),
  registerRequest: vi.fn(async () => ({})),
  getRuntimeStatus: vi.fn(async () => ({ servers: [{ name: 'filesystem', state: 'running' }] })),
  listMcpTools: vi.fn(async (_payload?: { name: string }): Promise<ElectronMcpToolDescriptor[]> => [{
    serverName: 'filesystem',
    name: 'filesystem::search',
    toolName: 'search',
    description: 'Search files.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  }]),
}))

const directTerminal: ElectronMcpToolDescriptor = {
  serverName: 'airi-terminal',
  name: 'airi-terminal::terminal_exec',
  toolName: 'terminal_exec',
  exposure: 'direct',
  inputSchema: { type: 'object', properties: {} },
}

function rendererPlugins(pinia: ReturnType<typeof createPinia>) {
  return [pinia, PiniaColada, createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false })]
}

vi.mock('@proj-airi/electron-vueuse', async () => {
  const { createContext } = await import('@moeru/eventa')
  const { shallowRef } = await import('vue')
  const context = createContext()
  return {
    useElectronEventaContext: () => shallowRef(context),
    useElectronEventaInvoke: (event: { receiveEvent?: { id?: string } }) => {
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:dual-path:get-config-receive')
        return vi.fn(async () => ({ activePath: 'closed-api', closedApi: { baseUrl: '', model: '' }, openLocal: { serverScript: '' }, continual: { replayRatio: 0.5 } }))
      if (event?.receiveEvent?.id?.startsWith('eventa:invoke:electron:dual-path:'))
        return vi.fn(async () => undefined)
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:list-tools-receive')
        return invokeMocks.listMcpTools
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:call-tool-receive')
        return invokeMocks.callMcpTool
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:get-runtime-status-receive')
        return invokeMocks.getRuntimeStatus
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:apply-and-restart-receive')
        return invokeMocks.applyAndRestart
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:read-config-text-receive')
        return invokeMocks.readConfig
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:write-config-text-receive')
        return invokeMocks.writeConfig
      if (event?.receiveEvent?.id === 'eventa:invoke:chat-request:register-receive')
        return invokeMocks.registerRequest
      if (event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:open-config-file-receive' || event?.receiveEvent?.id === 'eventa:invoke:electron:mcp:test-server-receive')
        return vi.fn()
      if (event?.receiveEvent?.id?.startsWith('eventa:invoke:chat-request:'))
        return vi.fn(async () => ({}))

      throw new Error(`Unexpected eventa invoke: ${JSON.stringify(event)}`)
    },
  }
})

describe('useTamagotchiMcpToolsStore', () => {
  beforeEach(() => {
    invokeMocks.listMcpTools.mockClear()
    invokeMocks.callMcpTool.mockClear()
    invokeMocks.registerRequest.mockReset().mockResolvedValue({})
  })

  it('clears a failed initial catalog read when a notification refresh succeeds', async () => {
    const scope = effectScope()
    onTestFinished(() => scope.stop())
    const catalog = scope.run(useMcpToolCatalog)!
    invokeMocks.listMcpTools.mockRejectedValueOnce(new Error('offline'))
    await catalog.refreshToolCatalog()
    expect(catalog.catalogError.value).toContain('offline')

    invokeMocks.listMcpTools.mockResolvedValueOnce([directTerminal])
    await useElectronEventaContext().value.emit(electronMcpToolsChanged, { serverName: 'airi-terminal' })
    expect(catalog.catalogError.value).toBe('')
    expect(catalog.availableTools.value).toEqual([directTerminal])
  })

  it('keeps the latest catalog across overlapping reads, failures and disposal (Issue #3956)', async () => {
    const scope = effectScope()
    onTestFinished(() => scope.stop())
    const catalog = scope.run(useMcpToolCatalog)!
    const context = useElectronEventaContext().value
    const notify = () => context.emit(electronMcpToolsChanged, { serverName: 'airi-terminal' })
    const first = Promise.withResolvers<ElectronMcpToolDescriptor[]>()
    invokeMocks.listMcpTools.mockReturnValueOnce(first.promise).mockResolvedValueOnce([directTerminal])
    const initial = catalog.refreshToolCatalog()
    await notify()
    first.resolve([])
    await initial
    expect(catalog.availableTools.value).toEqual([directTerminal])

    invokeMocks.listMcpTools.mockRejectedValueOnce(new Error('offline'))
    await notify()
    expect(catalog.catalogError.value).toContain('offline')
    expect(catalog.availableTools.value).toEqual([directTerminal])
    invokeMocks.listMcpTools.mockResolvedValueOnce([])
    await notify()
    expect(catalog.availableTools.value).toEqual([])
    expect(catalog.catalogError.value).toBe('')

    const pending = catalog.refreshToolCatalog()
    scope.stop()
    await pending
    await notify()
    expect(catalog.availableTools.value).toEqual([])
    expect(invokeMocks.listMcpTools).toHaveBeenCalledTimes(5)
    expect(invokeMocks.callMcpTool).not.toHaveBeenCalled()
  })

  it('respects unsaved exposure edits and host restrictions after a catalog change', () => {
    const disabled = { ...directTerminal, exposure: 'disabled', defaultExposure: 'direct' } as const
    expect(resolveToolExposure(disabled)).toBe('direct')
    expect(resolveToolExposure(disabled, 'router-only')).toBe('router-only')
    expect(resolveToolExposure(directTerminal, 'disabled')).toBe('disabled')
    expect(resolveToolExposure({ ...disabled, defaultExposure: 'disabled' }, 'direct')).toBe('disabled')
  })

  it('loads MCP tools, proxies execution, and clears them from the shared llm-tools store', async () => {
    const pinia = createPinia()
    let llmToolsStore!: ReturnType<typeof useLlmToolsStore>
    let store!: ReturnType<typeof useTamagotchiMcpToolsStore>
    const view = render(defineComponent({
      setup() {
        llmToolsStore = useLlmToolsStore()
        store = useTamagotchiMcpToolsStore()
        return () => h('div')
      },
    }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })
    const toolOptions = {} as Parameters<ExecutableTool['execute']>[1]

    await store.refresh()

    const mcpDefinitions = llmToolsStore.tools.filter(tool => tool.id.startsWith('mcp:'))
    const toolsetPrompts = useLlmToolsetPromptsStore(pinia)
    const listTools = llmToolsStore.getToolsByNames('builtIn_mcpListTools')[0]
    const callTool = llmToolsStore.getToolsByNames('builtIn_mcpCallTool')[0]

    expect(mcpDefinitions).toEqual([
      expect.objectContaining({
        id: 'mcp:builtIn_mcpListTools',
        name: 'builtIn_mcpListTools',
      }),
      expect.objectContaining({
        id: 'mcp:builtIn_mcpCallTool',
        name: 'builtIn_mcpCallTool',
      }),
    ])
    expect(llmToolsStore.activeTools.map(tool => tool.name)).toEqual(expect.arrayContaining(['builtIn_mcpListTools', 'builtIn_mcpCallTool']))
    expect(toolsetPrompts.activeToolsetPrompt).toContain(MCP_AGENT_EXECUTION_PROMPT)
    expect(JSON.stringify(llmToolsStore.$state)).not.toContain('execute')
    expect(listTools?.description).toContain('Servers at registration: ["filesystem"]')
    expect(listTools?.description).not.toContain('filesystem::search')
    expect(invokeMocks.callMcpTool).not.toHaveBeenCalled()

    const listResult = await listTools?.execute({}, toolOptions)
    const callResult = await callTool?.execute({
      name: 'filesystem::search',
      arguments: JSON.stringify({ query: 'hello', limit: 10 }),
    }, toolOptions)

    expect(invokeMocks.listMcpTools).toHaveBeenCalledTimes(2)
    expect(invokeMocks.listMcpTools.mock.calls[0]).toEqual([{}])
    expect(invokeMocks.listMcpTools.mock.calls[1]).toEqual([undefined])
    expect(invokeMocks.callMcpTool).toHaveBeenCalledWith({
      name: 'filesystem::search',
      arguments: { query: 'hello', limit: 10 },
      requestId: undefined,
      attribution: undefined,
    }, { signal: undefined })
    expect(listResult).toEqual(JSON.stringify([{
      serverName: 'filesystem',
      name: 'filesystem::search',
      toolName: 'search',
      description: 'Search files.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    }]))
    expect(callResult).toEqual(JSON.stringify({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    }))

    store.dispose()

    expect(llmToolsStore.tools.filter(tool => tool.id.startsWith('mcp:'))).toEqual([])
    expect(toolsetPrompts.activeToolsetPrompt).not.toContain(MCP_AGENT_EXECUTION_PROMPT)
  })

  // https://github.com/moeru-ai/airi/issues/3925
  // ROOT CAUSE:
  // The runtime registered the proxies with `proxy: 'explicit'`, and no chat control selects them.
  // The runtime now registers them with `proxy: 'active'` for external servers only.
  it('gives the chat model a route to external servers only (Issue #3925)', async () => {
    const pinia = createPinia()
    const view = render(defineComponent({ setup() {
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })
    const externalSearch: ElectronMcpToolDescriptor = {
      serverName: 'filesystem',
      name: 'filesystem::search',
      toolName: 'search',
      exposure: 'router-only',
      inputSchema: { type: 'object', properties: {} },
    }
    const catalog = [directTerminal, externalSearch]
    invokeMocks.getRuntimeStatus.mockResolvedValueOnce({ servers: [{ name: 'airi-terminal', state: 'running' }, { name: 'filesystem', state: 'running' }] })
    invokeMocks.listMcpTools.mockResolvedValueOnce(catalog)

    await useTamagotchiMcpToolsStore(pinia).refresh()

    const { activeTools } = useLlmToolsStore(pinia)
    expect(activeTools.map(tool => tool.name)).toEqual(expect.arrayContaining(['builtIn_mcpListTools', 'builtIn_mcpCallTool', 'terminal_exec']))
    const list = activeTools.find(tool => tool.name === 'builtIn_mcpListTools')!
    const call = activeTools.find(tool => tool.name === 'builtIn_mcpCallTool')!
    invokeMocks.listMcpTools.mockResolvedValueOnce(catalog)
    expect(JSON.parse(String(await list.execute({ name: null }, { callId: 'list' })))).toEqual([externalSearch])

    const refused = await call.execute({ name: directTerminal.name, arguments: '{}' }, { callId: 'bundled' })

    expect(JSON.parse(String(refused))).toMatchObject({ isError: true, dispatchOutcome: 'failed_before_dispatch' })
    expect(invokeMocks.callMcpTool).not.toHaveBeenCalled()
  })

  it('registers no MCP proxies without a connected server', async () => {
    const pinia = createPinia()
    const view = render(defineComponent({ setup() {
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })
    invokeMocks.getRuntimeStatus.mockResolvedValueOnce({ servers: [] })
    invokeMocks.listMcpTools.mockResolvedValueOnce([])

    await useTamagotchiMcpToolsStore(pinia).refresh()

    expect(useLlmToolsStore(pinia).tools.filter(tool => tool.id.startsWith('mcp:'))).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  // A rejected Terminal registration stopped the Chat hook chain before generation.
  // The hook now handles the rejection and leaves Terminal without a request ID.
  it('keeps normal Chat running when Terminal request registration fails', async () => {
    const pinia = createPinia()
    const view = render(defineComponent({ setup() {
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })
    const chat = useChatStore(pinia)
    await useTamagotchiMcpToolsStore(pinia).refresh()
    const nextHook = vi.fn(async () => {})
    chat.onBeforeSend(nextHook)
    const text = 'Read the fixture.'
    const context = { sessionId: 'session-a', turnId: 'turn-a', message: { role: 'user' as const, content: text }, contexts: {}, composedMessage: [] }
    invokeMocks.registerRequest.mockRejectedValueOnce(new Error('Host registration unavailable.'))

    await chat.emitBeforeSendHooks(text, context)

    expect(invokeMocks.registerRequest).toHaveBeenCalledWith({ sessionId: 'session-a', turnId: 'turn-a', text })
    expect(nextHook).toHaveBeenCalledOnce()

    const list = useLlmToolsStore(pinia).getToolsByNames('builtIn_mcpListTools')[0]!
    await expect(list.execute({}, { callId: 'call-1' })).resolves.toContain('filesystem::search')
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  // The settings page restarted the servers without updating the leader's tool definitions.
  // The page now calls the existing leader action after restart.
  it('refreshes the Chat leader tools after Terminal changes in the settings window', async () => {
    const leader = setupSynced({ leadership: 'leader-only', profileId: 'test-profile' })
    const follower = setupSynced({ leadership: 'follower-only', profileId: 'test-profile' })
    const leaderPinia = createPinia().use(leader.pinia)
    const followerPinia = createPinia().use(follower.pinia)
    let leaderRuntime!: ReturnType<typeof usePiniaSynced>
    const leaderView = render(defineComponent({ setup() {
      leaderRuntime = usePiniaSynced()
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: [...rendererPlugins(leaderPinia), leader.vue] } })
    onTestFinished(() => {
      leaderView.unmount()
      disposePinia(leaderPinia)
    })
    let saved = false
    let running = false
    invokeMocks.readConfig.mockImplementation(async () => ({ text: JSON.stringify({ terminalEnabled: saved, mcpServers: {} }) }))
    invokeMocks.writeConfig.mockImplementation(async ({ text }: { text: string }) => {
      saved = JSON.parse(text).terminalEnabled === true
      return { text }
    })
    invokeMocks.applyAndRestart.mockImplementation(async () => {
      running = saved
      return { started: running ? [{ name: 'airi-terminal' }] : [], skipped: [], failed: [] }
    })
    invokeMocks.getRuntimeStatus.mockImplementation(async () => ({ servers: running ? [{ name: 'airi-terminal', state: 'running' }] : [] }))
    const originalList = invokeMocks.listMcpTools.getMockImplementation()!
    invokeMocks.listMcpTools.mockImplementation(async payload => running && (!payload?.name || payload.name === directTerminal.name) ? [directTerminal] : [])
    onTestFinished(() => {
      invokeMocks.listMcpTools.mockImplementation(originalList)
      invokeMocks.getRuntimeStatus.mockResolvedValue({ servers: [{ name: 'filesystem', state: 'running' }] })
    })
    await vi.waitFor(() => expect(leaderRuntime.isLeader()).toBe(true))
    await useTamagotchiMcpToolsStore(leaderPinia).refresh()
    const leaderTools = useLlmToolsStore(leaderPinia)
    const terminalIsVisible = () => leaderTools.activeTools.some(tool => tool.name === 'terminal_exec')
    expect(terminalIsVisible()).toBe(false)

    let followerRuntime!: ReturnType<typeof usePiniaSynced>
    const settings = render(defineComponent({ setup() {
      followerRuntime = usePiniaSynced()
      return () => h(McpSettings)
    } }), { global: { plugins: [...rendererPlugins(followerPinia), follower.vue], directives: { 'track-button': {} } } })
    onTestFinished(() => {
      settings.unmount()
      disposePinia(followerPinia)
    })
    await vi.waitFor(() => expect(followerRuntime.getLeaderId()).toBe(leaderRuntime.participantId))
    await expect.element(settings.getByTestId('terminal-connection-status')).toHaveTextContent('status.unknown')
    const terminalSwitch = settings.getByTestId('terminal-enabled-switch')
    const apply = settings.getByRole('button', { name: 'settings.pages.modules.mcp-server.actions.apply-and-restart' })
    await terminalSwitch.click()
    await apply.click()
    await expect.element(settings.getByTestId('terminal-connection-status')).toHaveTextContent('status.running')
    await expect.poll(terminalIsVisible).toBe(true)

    await terminalSwitch.click()
    await apply.click()
    await expect.element(settings.getByTestId('terminal-connection-status')).toHaveTextContent('status.unknown')
    await expect.poll(terminalIsVisible).toBe(false)
    expect(invokeMocks.callMcpTool).not.toHaveBeenCalled()
  })

  it('uses private Host evidence for progress without exposing it to the provider', async () => {
    const pinia = createPinia()
    const view = render(defineComponent({ setup() {
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })
    invokeMocks.getRuntimeStatus.mockResolvedValue({ servers: [{ name: 'airi-terminal', state: 'running' }] })
    invokeMocks.listMcpTools.mockResolvedValue([directTerminal])
    invokeMocks.registerRequest.mockResolvedValueOnce({ requestId: 'request' })
    await useTamagotchiMcpToolsStore(pinia).refresh()
    const owner = { sessionId: 'session', turnId: 'turn' }
    const text = 'List the files.'
    await useChatStore(pinia).emitBeforeSendHooks(text, { ...owner, message: { role: 'user', content: text }, contexts: {}, composedMessage: [] })
    const terminal = useLlmToolsStore(pinia).activeTools.find(tool => tool.function.name === 'terminal_exec')!
    const tool: Tool = {
      ...terminal,
      execute: (input, options) => terminal.execute(input, Object.assign({}, options, { attribution: { ...owner, toolCallId: options.toolCallId } })),
    }
    let step = 0
    const prompts: boolean[] = []
    const fetch: typeof globalThis.fetch = async (_, init) => {
      step++
      expect(String(init?.body)).not.toContain('private-digest')
      prompts.push(String(init?.body).includes('Progress checkpoint'))
      if (step <= 4)
        invokeMocks.callMcpTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Read' }], decisionEvidence: { digest: 'private-digest' } })
      const delta = step > 4 ? { content: 'Done' } : { tool_calls: [{ index: 0, id: `call-${step}`, type: 'function', function: { name: 'terminal_exec', arguments: '{}' } }] }
      const chunk = { choices: [{ index: 0, delta, finish_reason: step > 4 ? 'stop' : 'tool_calls' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    await streamFrom({
      model: 'test',
      chatProvider: { generation: model => ({ protocol: 'chat-completions', config: { model, baseURL: 'https://example.test/v1/', fetch } }) },
      conversation: { turns: [] },
      options: { tools: [tool] },
    })
    expect(prompts).toEqual([false, false, false, false, true])
    expect(invokeMocks.callMcpTool).toHaveBeenCalledTimes(4)
  })

  it('keeps bundled Computer Use on stable direct tools without generic MCP proxies', async () => {
    const pinia = createPinia()
    const view = render(defineComponent({ setup() {
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })

    const directComputerUse: ElectronMcpToolDescriptor = {
      serverName: 'airi-terminal',
      name: 'airi-terminal::computer_observe',
      toolName: 'computer_observe',
      exposure: 'direct',
      inputSchema: { type: 'object', properties: {} },
    }
    invokeMocks.getRuntimeStatus.mockResolvedValue({ servers: [{ name: 'airi-terminal', state: 'running' }] })
    invokeMocks.listMcpTools.mockImplementation(async payload => payload?.name === undefined ? [directComputerUse] : [directComputerUse])

    await useTamagotchiMcpToolsStore(pinia).refresh()

    const registered = useLlmToolsStore(pinia).tools.filter(item => item.id.startsWith('mcp:'))
    expect(registered.map(item => item.name)).toEqual(['computer_observe'])

    const tool = useLlmToolsStore(pinia).activeTools.find(item => item.name === 'computer_observe')
    expect(tool).toBeDefined()
    await tool?.execute({}, { callId: 'capabilities' })
    expect(invokeMocks.callMcpTool).toHaveBeenCalledWith(expect.objectContaining({ name: directComputerUse.name, arguments: {} }), expect.any(Object))
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  // A slow discovery response could replace the tools from a newer restart.
  // Only the latest refresh can now publish tool definitions.
  it('ignores a discovery response that predates the latest refresh', async () => {
    const pinia = createPinia()
    const view = render(defineComponent({ setup() {
      useTamagotchiMcpToolsStore()
      return () => h('div')
    } }), { global: { plugins: rendererPlugins(pinia) } })
    onTestFinished(() => {
      view.unmount()
      disposePinia(pinia)
    })
    const stale = Promise.withResolvers<ElectronMcpToolDescriptor[]>()
    invokeMocks.listMcpTools.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([])
    const store = useTamagotchiMcpToolsStore(pinia)
    const earlier = store.refresh()
    await store.refresh()
    stale.resolve([directTerminal])
    await earlier

    expect(useLlmToolsStore(pinia).activeTools.map(tool => tool.name)).not.toContain('terminal_exec')
  })
})
