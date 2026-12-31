import type { Client, ClientOptions } from '@modelcontextprotocol/sdk/client/index.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ElectronMainContextExtensions, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'

import type { AutoApprovalReviewResult } from '../../../../shared/eventa/terminal-approval'

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { platform } from 'node:process'

import { createContext, defineInvoke } from '@moeru/eventa'
import { StratifiedReplayBuffer } from '@proj-airi/computer-use-mcp'
import { resolveLlmTools } from '@proj-airi/stage-ui/stores/ai/chat-llm/tool-resolver'
import { createMcpTools } from '@proj-airi/stage-ui/tools/mcp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { electronMcpCallTool, electronMcpListTools } from '../../../../shared/eventa'
import { PendingActionManager } from '../computer-use/action-manager'
import { ChatTools } from '../dual-path/chat'
import { createMcpManager, createMcpServersService } from './index'

const testPlatform = vi.hoisted(() => ({ current: undefined as NodeJS.Platform | undefined }))

vi.mock('node:process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:process')>()
  return {
    ...original,
    get platform() { return testPlatform.current ?? original.platform },
  }
})

const appMock = vi.hoisted(() => ({
  isPackaged: false,
  getAppPath: vi.fn(),
  getPath: vi.fn(),
  getVersion: vi.fn(),
}))

const shellMock = vi.hoisted(() => ({
  showItemInFolder: vi.fn(),
}))

const modelAllow: AutoApprovalReviewResult = { decision: 'allow', reasonCode: 'model_allow', hasUserTranscript: true }
const modelRefuse: AutoApprovalReviewResult = { decision: 'refuse', reasonCode: 'model_refuse', hasUserTranscript: true }
const clientMocks = vi.hoisted(() => ({
  options: [] as Array<ClientOptions | undefined>,
  instances: [] as Array<Pick<Client, 'onclose' | 'onerror'>>,
  callTool: vi.fn<Client['callTool']>(),
  privateRequest: vi.fn(),
  close: vi.fn(),
  connect: vi.fn(),
  listTools: vi.fn(),
}))

vi.mock('electron', () => ({
  app: appMock,
  shell: shellMock,
}))

vi.mock('@guiiai/logg', () => ({
  useLogg: vi.fn(() => ({
    useGlobalConfig: () => ({
      debug: vi.fn(),
      warn: vi.fn(),
      withError: vi.fn(() => ({ warn: vi.fn() })),
      withFields: vi.fn(() => ({ debug: vi.fn(), log: vi.fn(), warn: vi.fn(), withError: vi.fn(() => ({ warn: vi.fn() })) })),
    }),
  })),
}))

vi.mock('../../../libs/bootkit/lifecycle', () => ({
  onAppBeforeQuit: vi.fn(),
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', async (importOriginal) => {
  const { Client } = await importOriginal<typeof import('@modelcontextprotocol/sdk/client/index.js')>()
  return {
    Client: class extends Client {
      constructor(...args: ConstructorParameters<typeof Client>) {
        super(...args)
        clientMocks.instances.push(this)
        clientMocks.options.push(args[1])
      }

      callTool = clientMocks.callTool
      close = clientMocks.close
      connect = clientMocks.connect

      override async request(...[request, schema, options]: Parameters<Client['request']>) {
        if (request.method === 'tools/list')
          return clientMocks.listTools.call(this, request.params, options)
        return clientMocks.privateRequest.call(this, request, schema, options)
      }
    },
  }
})

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async () => {
  const { PassThrough } = await import('node:stream')

  return {
    StdioClientTransport: class {
      stderr = new PassThrough()
      pid = 101

      constructor(readonly server: unknown) {}

      close = vi.fn(async () => undefined)
    },
  }
})

const httpTransportMock = vi.hoisted(() => ({
  options: undefined as unknown,
  url: undefined as URL | undefined,
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL, options?: unknown) {
      httpTransportMock.url = url
      httpTransportMock.options = options
    }

    close = vi.fn(async () => undefined)
  },
}))

describe('createMcpManager', () => {
  let userDataPath: string
  const managers: ReturnType<typeof createMcpManager>[] = []

  beforeEach(async () => {
    vi.clearAllMocks()
    clientMocks.instances.length = 0
    clientMocks.options.length = 0
    appMock.isPackaged = false
    httpTransportMock.options = undefined
    httpTransportMock.url = undefined
    userDataPath = await mkdtemp(join(tmpdir(), 'airi-mcp-discovery-'))
    appMock.getPath.mockReturnValue(userDataPath)
    appMock.getAppPath.mockReturnValue(join(userDataPath, 'app'))
    appMock.getVersion.mockReturnValue('0.10.0')
    clientMocks.close.mockResolvedValue(undefined)
    clientMocks.connect.mockResolvedValue(undefined)
    clientMocks.listTools.mockResolvedValue({ tools: [] })
    clientMocks.callTool.mockReset()
    clientMocks.privateRequest.mockReset()
  })

  afterEach(async () => {
    for (const manager of managers.splice(0))
      await manager.stopAll()
    await rm(userDataPath, { recursive: true, force: true })
    testPlatform.current = undefined
    vi.unstubAllEnvs()
  })

  async function startServers(...serverNames: string[]) {
    await writeFile(join(userDataPath, 'mcp.json'), JSON.stringify({
      mcpServers: Object.fromEntries(serverNames.map(name => [name, { command: 'test-mcp-server' }])),
    }))
    const manager = createMcpManager()
    managers.push(manager)
    expect((await manager.applyAndRestart()).failed).toEqual([])
    return manager
  }

  // https://github.com/moeru-ai/airi/issues/3956
  // ROOT CAUSE:
  //
  // The client ignored tool list notifications, so open settings kept the initial catalog.
  // Only the active client now forwards changes to settings for a fresh read.
  it('forwards tool changes only from the active session (Issue #3956)', async () => {
    const manager = await startServers('memory')
    const tools = clientMocks.options[0]?.listChanged?.tools
    expect(tools?.autoRefresh).toBe(false)
    const changed = vi.fn()
    manager.onToolsChanged(changed)
    tools?.onChanged(null, null)
    expect(changed).toHaveBeenCalledWith('memory')
    expect(clientMocks.listTools).not.toHaveBeenCalled()

    clientMocks.close.mockImplementationOnce(async () => tools?.onChanged(null, null))
    await manager.applyAndRestart()
    tools?.onChanged(null, null)
    await manager.testServer({ name: 'memory', config: { command: 'test-mcp-server' } })
    expect(clientMocks.options[2]?.listChanged).toBeUndefined()
    const current = clientMocks.options[1]?.listChanged?.tools
    clientMocks.instances[1].onclose?.()
    current?.onChanged(null, null)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('returns the completed Turbo result inside the same Terminal tool call', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-a', turnId: 'turn-a', toolCallId: 'call-a' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Read the requested fixture.' }, 71)
    actions.setTerminalTurbo(attribution.sessionId, 71, true)
    const notify = vi.fn(async notice => ({ status: 'stored' as const, sessionId: notice.sessionId, messageId: `terminal:${notice.actionId}` }))
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: operation => operation(new AbortController().signal, () => {}),
      notify,
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'terminal_exec', inputSchema: { type: 'object' } }] })
    const makeSnapshot = (preparedId: string, toolCallId: string, command: string) => ({
      protocol: 'airi-terminal-approval/1',
      preparedId,
      requestId: request.id,
      toolCallId,
      command,
      shell: 'fixture-shell',
      argv: ['--command', command],
      effectiveCwd: '/fixture',
      cwdSource: 'runner-state',
      timeoutMs: 1_000,
      executorPid: 101,
      executorPlatform: 'fixture',
      executorCwd: '/fixture',
      detached: false,
      windowsHide: true,
    })
    const firstSnapshot = makeSnapshot('prepared-a', attribution.toolCallId, 'Write-Output completed')
    const secondAttribution = { ...attribution, toolCallId: 'call-b' }
    const secondSnapshot = makeSnapshot('prepared-b', secondAttribution.toolCallId, 'Write-Output next')
    clientMocks.callTool
      .mockResolvedValueOnce({ content: [], structuredContent: { status: 'approval_required', preparedTerminal: firstSnapshot } })
      .mockResolvedValueOnce({ content: [], structuredContent: { status: 'approval_required', preparedTerminal: secondSnapshot } })
    const requestStarted = Promise.withResolvers<void>()
    const releaseExecution = Promise.withResolvers<void>()
    let executionCount = 0
    clientMocks.privateRequest.mockImplementation(async () => {
      executionCount++
      if (executionCount === 1) {
        requestStarted.resolve()
        await releaseExecution.promise
      }
      return { content: [{ type: 'text', text: `fixture command ${executionCount} completed` }], structuredContent: { terminalLifecycle: 'closed', backendResult: { exitCode: 0, timedOut: false } } }
    })

    let callSettled = false
    const pending = manager.callTool({
      name: 'airi-terminal::terminal_exec',
      arguments: { command: firstSnapshot.command },
      requestId: request.id,
      attribution,
    }, 71).then((result) => {
      callSettled = true
      return result
    })
    await requestStarted.promise
    await Promise.resolve()

    expect(callSettled).toBe(false)
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'airi/terminal/execute-prepared' }),
      expect.anything(),
      expect.objectContaining({ timeout: 31_000, maxTotalTimeout: 31_000 }),
    )

    releaseExecution.resolve()
    const result = await pending

    expect(result.structuredContent).toMatchObject({ status: 'executed', approval: 'turbo' })
    expect(result.content?.[0]?.text).toContain('fixture command 1 completed')
    expect(result.content?.[0]?.text).not.toContain('Exit code zero confirms Shell completion')
    expect(result.content?.[0]?.text).not.toContain('executionTarget')
    expect(actions.get(String(result.structuredContent?.hostActionId))?.settlement).toMatchObject({ outcome: 'success', exitCode: 0 })

    const next = await manager.callTool({
      name: 'airi-terminal::terminal_exec',
      arguments: { command: secondSnapshot.command },
      requestId: request.id,
      attribution: secondAttribution,
    }, 71)

    expect(next.structuredContent).toMatchObject({ status: 'executed', approval: 'turbo' })
    expect(next.content?.[0]?.text).toContain('fixture command 2 completed')
    expect(clientMocks.privateRequest).toHaveBeenCalledTimes(2)
    expect(notify).not.toHaveBeenCalled()
  })

  it('routes a Computer Use mutation through the shared Host approval dialog', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-computer', turnId: 'turn-computer', toolCallId: 'call-computer' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    const presentComputerUse = vi.fn(async () => true)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    expect((await manager.listTools()).find(tool => tool.toolName === 'computer_act')?.exposure).toBe('direct')
    clientMocks.callTool.mockResolvedValue({
      content: [{ type: 'text', text: 'Approval required.' }],
      structuredContent: { status: 'approval_required', pendingActionId: 'pending-computer', toolName: 'computer_act', action: { kind: 'click', input: { x: 10, y: 20 } }, transparency: { intent: 'Click the requested point.' } },
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Clicked.' }], structuredContent: { status: 'executed', action: 'click' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71)

    expect(presentComputerUse).toHaveBeenCalledWith(expect.objectContaining({ actionId: 'pending-computer', requestId: request.id, toolName: 'computer_act', summary: 'Click the requested point.' }), expect.anything())
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.objectContaining({ timeout: 15_000, maxTotalTimeout: 15_000 }))
    expect(result.structuredContent).toMatchObject({ status: 'executed', action: 'click' })
  })

  it('holds the Computer Use lease until the execution reply, including across a connection restart', async () => {
    const actions = new PendingActionManager()
    const origin = { sessionId: 'session-lease', turnId: 'turn-lease' }
    const request = actions.registerRequest({ ...origin, text: 'Change the desktop.' }, 71)
    const presentComputerUse = vi.fn(async () => true)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    clientMocks.privateRequest.mockImplementation(async ({ method, params }) => {
      if (method === 'airi/computer-use/reject-prepared')
        return { content: [], structuredContent: { status: 'rejected' } }
      started.resolve()
      await reply.promise
      return { content: [], structuredContent: { status: 'executed', pendingActionId: params.pendingActionId } }
    })
    function click(toolCallId: string) {
      clientMocks.callTool.mockResolvedValueOnce({
        content: [],
        structuredContent: { status: 'approval_required', pendingActionId: toolCallId, toolName: 'computer_act', action: { kind: 'click' } },
      })
      return manager.callTool({ name: 'airi-terminal::computer_act', requestId: request.id, attribution: { ...origin, toolCallId } }, 71)
    }

    const first = click('first')
    await started.promise
    await manager.applyAndRestart()
    await expect(click('second')).resolves.toMatchObject({ dispatchOutcome: 'failed_before_dispatch' })
    expect(presentComputerUse).toHaveBeenCalledOnce()
    reply.resolve()
    await first
    await expect(click('third')).resolves.toMatchObject({ structuredContent: { status: 'executed' } })
    expect(presentComputerUse).toHaveBeenCalledTimes(2)
  })

  it('keeps the Computer Use lease when a failed reply reports an unknown outcome', async () => {
    const actions = new PendingActionManager()
    const origin = { sessionId: 'session-unknown-lease', turnId: 'turn-unknown-lease' }
    const request = actions.registerRequest({ ...origin, text: 'Change the desktop.' }, 71)
    const presentComputerUse = vi.fn(async () => true)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({
      content: [],
      structuredContent: { status: 'approval_required', pendingActionId: 'pending-unknown', toolName: 'computer_act', action: { kind: 'click' } },
    })
    clientMocks.privateRequest.mockImplementation(async ({ method }) => {
      if (method === 'airi/computer-use/reject-prepared')
        return { content: [], structuredContent: { status: 'rejected' } }
      return {
        content: [],
        structuredContent: { status: 'failed', execution: { kind: 'execution', status: 'unknown', doNotReplay: true } },
      }
    })

    const first = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution: { ...origin, toolCallId: 'call-unknown' } }, 71)
    expect(first.structuredContent).toMatchObject({ status: 'failed' })
    const second = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution: { ...origin, toolCallId: 'call-after-unknown' } }, 71)
    expect(second).toMatchObject({ dispatchOutcome: 'failed_before_dispatch' })
    expect(presentComputerUse).toHaveBeenCalledOnce()
  })

  it('still requires Computer Use approval when only Terminal Turbo is active', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-terminal-only-turbo', turnId: 'turn-terminal-only-turbo', toolCallId: 'call-terminal-only-turbo' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    actions.setTerminalTurbo(attribution.sessionId, 71, true)
    const presentComputerUse = vi.fn(async () => true)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({ content: [], structuredContent: { status: 'approval_required', pendingActionId: 'pending-terminal-only', toolName: 'computer_act', action: { kind: 'click', input: { x: 10, y: 20 } } } })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Clicked.' }], structuredContent: { status: 'executed', action: 'click' } })

    await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71)

    expect(presentComputerUse).toHaveBeenCalledOnce()
    expect(actions.computerUseTurboSignal(attribution.sessionId, 71)).toBeUndefined()
  })

  it('skips the Computer Use approval dialog while Computer Use Turbo is active', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-turbo-computer', turnId: 'turn-turbo-computer', toolCallId: 'call-turbo-computer' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    actions.setComputerUseTurbo(attribution.sessionId, 71, true)
    const presentComputerUse = vi.fn(async () => false)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({ content: [], structuredContent: { status: 'approval_required', pendingActionId: 'pending-turbo-computer', toolName: 'computer_act', action: { kind: 'click', input: { x: 10, y: 20 } } } })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Clicked.' }], structuredContent: { status: 'executed', action: 'click' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71)

    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(result.structuredContent).toMatchObject({ status: 'executed', action: 'click' })
  })

  it('refuses a coordinate click in Computer Use Auto without review or a dialog', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-click', turnId: 'turn-auto-click', toolCallId: 'call-auto-click' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const presentComputerUse = vi.fn(async () => false)
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-click',
        toolName: 'computer_act',
        action: { kind: 'click', input: { x: 10, y: 20 } },
        context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
      },
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Rejected.' }], structuredContent: { status: 'rejected' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71)

    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(reviewAuto).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(result.structuredContent).toMatchObject({ status: 'rejected', approval: 'auto' })
  })

  it('refuses an Auto scroll whose destination cannot be pinned to the frozen window', async () => {
    vi.stubEnv('COMPUTER_USE_EXECUTOR', 'auv')
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-scroll', turnId: 'turn-auto-scroll', toolCallId: 'call-auto-scroll' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Scroll.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const presentComputerUse = vi.fn(async () => false)
    const reviewAuto = vi.fn(async () => modelRefuse)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-scroll',
        toolName: 'computer_act',
        action: { kind: 'scroll', input: { deltaY: 40 } },
        context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
      },
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Rejected.' }], structuredContent: { status: 'rejected' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { deltaY: 40 }, requestId: request.id, attribution }, 71)

    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(reviewAuto).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(result.structuredContent).toMatchObject({ status: 'rejected', approval: 'auto', reason: 'Computer Use Auto cannot pin scrolling to the frozen application.' })
  })

  it('allows pinned scroll and safe navigation keys directly under task-level Auto on windows-native', async () => {
    testPlatform.current = 'win32'
    vi.stubEnv('COMPUTER_USE_EXECUTOR', 'windows-native')
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-task', turnId: 'turn-auto-task', toolCallId: 'call-auto-scroll-ok' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Scroll and switch tabs.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes', allowedApps: ['Notes', 'Google Chrome'] })
    const presentComputerUse = vi.fn(async () => false)
    const reviewAuto = vi.fn(async () => modelRefuse)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Executed.' }], structuredContent: { status: 'executed' } })

    // Pinned scroll in second authorized task app
    clientMocks.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-scroll-pinned',
        toolName: 'computer_act',
        action: { kind: 'scroll', input: { deltaY: -120 } },
        context: { available: true, appName: 'Google Chrome', windowTitle: 'Docs' },
      },
    })
    const scrollResult = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { deltaY: -120 }, requestId: request.id, attribution }, 71)
    expect(scrollResult.isError).not.toBe(true)

    // Safe tab-switching hotkey in authorized app
    clientMocks.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-tab-switch',
        toolName: 'computer_act',
        action: { kind: 'press_keys', input: { keys: ['Ctrl', 'Tab'] } },
        context: { available: true, appName: 'Google Chrome', windowTitle: 'Docs' },
      },
    })
    const keyResult = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { keys: ['Ctrl', 'Tab'] }, requestId: request.id, attribution: { ...attribution, toolCallId: 'call-auto-tab' } }, 71)
    expect(keyResult.isError).not.toBe(true)

    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(reviewAuto).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledTimes(2)
    expect(clientMocks.privateRequest).toHaveBeenNthCalledWith(1, expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
  })

  it('allows focus_app from AIRI self window into an authorized Auto task app without review', async () => {
    testPlatform.current = 'win32'
    vi.stubEnv('COMPUTER_USE_EXECUTOR', 'windows-native')
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-focus-self', turnId: 'turn-auto-focus-self', toolCallId: 'call-focus-self' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Focus Notes.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'AiriDemoNotes.exe', allowedApps: ['AiriDemoNotes.exe', 'AiriDemoDocs.exe'] })
    const presentComputerUse = vi.fn(async () => false)
    const reviewAuto = vi.fn(async () => modelRefuse)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-focus-self',
        toolName: 'computer_act',
        action: { kind: 'focus_app', input: { app: 'AiriDemoDocs.exe' } },
        context: { available: true, appName: 'electron.exe', windowTitle: 'AIRI', ownerPid: process.pid },
      },
    })
    clientMocks.privateRequest.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Focused.' }], structuredContent: { status: 'executed' } })

    const res = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { action: 'focus', app: 'AiriDemoDocs.exe' }, requestId: request.id, attribution }, 71)
    expect(res.isError).not.toBe(true)
    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(reviewAuto).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
  })

  it('refuses a Computer Use Auto click in a password manager without dispatching it', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-deny', turnId: 'turn-auto-deny', toolCallId: 'call-auto-deny' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Open the vault.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-deny',
        toolName: 'computer_act',
        action: { kind: 'click', input: { x: 1, y: 2 } },
        context: { available: true, appName: '1Password', windowTitle: 'Vault' },
      },
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Rejected.' }], structuredContent: { status: 'rejected' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 1, y: 2 }, requestId: request.id, attribution }, 71)

    expect(reviewAuto).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(result.structuredContent).toMatchObject({ approval: 'auto', status: 'rejected' })
  })

  it('reuses one Computer Use Auto review for the same card', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-cache', turnId: 'turn-auto-cache', toolCallId: 'call-auto-cache' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Type twice.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    const prepared = {
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-cache',
        toolName: 'computer_act',
        action: { kind: 'type_text', input: { text: 'hello' } },
        context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
      },
    }
    const desktopState = {
      content: [],
      structuredContent: {
        runState: {
          foregroundContext: { available: true, appName: 'Notes', windowTitle: 'Notes' },
        },
      },
    }
    clientMocks.callTool.mockImplementation(async (request) => {
      if (request.name === 'desktop_get_state')
        return desktopState
      return prepared
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Typed.' }], structuredContent: { status: 'executed' } })

    await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { text: 'hello' }, requestId: request.id, attribution }, 71)
    clientMocks.callTool.mockImplementation(async (request) => {
      if (request.name === 'desktop_get_state')
        return desktopState
      return { ...prepared, structuredContent: { ...prepared.structuredContent, pendingActionId: 'pending-auto-cache-2' } }
    })
    await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { text: 'hello' }, requestId: request.id, attribution }, 71)

    expect(reviewAuto).toHaveBeenCalledTimes(2)
  })

  it('reviews a grounded desktop click with its target label', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-grounding', turnId: 'turn-auto-grounding', toolCallId: 'call-auto-grounding' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Click Save.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockImplementation(async (call) => {
      if (call.name === 'desktop_get_state') {
        return {
          content: [],
          structuredContent: {
            runState: {
              foregroundContext: { available: true, appName: 'Notes', windowTitle: 'Notes' },
              lastGroundingSnapshot: { snapshotId: 'snapshot-1', targetCandidates: [{ id: 'candidate-1', label: 'Save' }] },
            },
          },
        }
      }
      return {
        content: [],
        structuredContent: {
          status: 'approval_required',
          pendingActionId: 'pending-auto-grounding',
          preparedGrounding: { snapshotId: 'snapshot-1', candidateId: 'candidate-1', candidateLabel: 'Save' },
          toolName: 'computer_act',
          action: { kind: 'desktop_click_target', input: { candidateId: 'candidate-1' } },
          context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
        },
      }
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Clicked.' }], structuredContent: { status: 'executed' } })

    await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { candidateId: 'candidate-1' }, requestId: request.id, attribution }, 71)

    expect(reviewAuto).toHaveBeenCalledWith(expect.objectContaining({
      turnId: attribution.turnId,
      card: expect.objectContaining({ targetName: 'Save', targetCandidateId: 'candidate-1', groundingSnapshotId: 'snapshot-1' }),
    }), expect.any(AbortSignal))
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
  })

  it('refuses to dispatch after Auto review when the grounding snapshot changes', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-grounding-stale', turnId: 'turn-auto-grounding-stale', toolCallId: 'call-auto-grounding-stale' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Click Save.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    const prepared = {
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-grounding-stale',
        preparedGrounding: { snapshotId: 'snapshot-1', candidateId: 'candidate-1', candidateLabel: 'Save' },
        toolName: 'computer_act',
        action: { kind: 'desktop_click_target', input: { candidateId: 'candidate-1' } },
        context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
      },
    }
    let stateReads = 0
    clientMocks.callTool.mockImplementation(async (call) => {
      if (call.name === 'desktop_get_state') {
        stateReads += 1
        const snapshotId = stateReads === 1 ? 'snapshot-1' : 'snapshot-2'
        const label = stateReads === 1 ? 'Save' : 'Delete'
        return {
          content: [],
          structuredContent: {
            runState: {
              foregroundContext: { available: true, appName: 'Notes', windowTitle: 'Notes' },
              lastGroundingSnapshot: { snapshotId, targetCandidates: [{ id: 'candidate-1', label }] },
            },
          },
        }
      }
      return prepared
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Rejected.' }], structuredContent: { status: 'rejected' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { candidateId: 'candidate-1' }, requestId: request.id, attribution }, 71)

    expect(reviewAuto).toHaveBeenCalledOnce()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(result.structuredContent).toMatchObject({ status: 'rejected', approval: 'auto', reason: 'The grounding snapshot changed before dispatch.' })
  })

  it('refuses a desktop click when prepared grounding is missing', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-grounding-missing', turnId: 'turn-auto-grounding-missing', toolCallId: 'call-auto-grounding-missing' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Click Save.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockImplementation(async (call) => {
      if (call.name === 'desktop_get_state') {
        return {
          content: [],
          structuredContent: {
            runState: {
              foregroundContext: { available: true, appName: 'Notes', windowTitle: 'Notes' },
              lastGroundingSnapshot: { snapshotId: 'snapshot-live', targetCandidates: [{ id: 'candidate-1', label: 'Save' }] },
            },
          },
        }
      }
      return {
        content: [],
        structuredContent: {
          status: 'approval_required',
          pendingActionId: 'pending-auto-grounding-missing',
          toolName: 'computer_act',
          action: { kind: 'desktop_click_target', input: { candidateId: 'candidate-1' } },
          context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
        },
      }
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Rejected.' }], structuredContent: { status: 'rejected' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { candidateId: 'candidate-1' }, requestId: request.id, attribution }, 71)

    expect(reviewAuto).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(result.structuredContent).toMatchObject({ status: 'rejected', approval: 'auto', reason: 'Desktop click approval is missing prepared grounding.' })
  })

  it('refuses to dispatch after Auto review when the foreground window changes', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-auto-recheck', turnId: 'turn-auto-recheck', toolCallId: 'call-auto-recheck' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Type once.' }, 71)
    actions.setGrant('computer_use', attribution.sessionId, 71, 'auto', { frozenAppName: 'Notes' })
    const reviewAuto = vi.fn(async () => modelAllow)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      reviewAuto,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    const prepared = {
      content: [],
      structuredContent: {
        status: 'approval_required',
        pendingActionId: 'pending-auto-recheck',
        toolName: 'computer_act',
        action: { kind: 'type_text', input: { text: 'hello' } },
        context: { available: true, appName: 'Notes', windowTitle: 'Notes' },
      },
    }
    clientMocks.callTool.mockImplementation(async (request) => {
      if (request.name === 'desktop_get_state') {
        return {
          content: [],
          structuredContent: {
            runState: {
              foregroundContext: { available: true, appName: 'Notes', windowTitle: 'Other window' },
            },
          },
        }
      }
      return prepared
    })
    clientMocks.privateRequest.mockResolvedValue({ content: [{ type: 'text', text: 'Rejected.' }], structuredContent: { status: 'rejected' } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { text: 'hello' }, requestId: request.id, attribution }, 71)

    expect(reviewAuto).toHaveBeenCalledOnce()
    expect(clientMocks.privateRequest).toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
    expect(clientMocks.privateRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'airi/computer-use/execute-prepared' }), expect.anything(), expect.anything())
    expect(result.structuredContent).toMatchObject({ status: 'rejected', approval: 'auto', reason: 'The foreground window changed before dispatch.' })
  })

  it('cancels a queued Computer Use dispatch when Turbo is turned off', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-revoked-turbo', turnId: 'turn-revoked-turbo', toolCallId: 'call-revoked-turbo' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    actions.setComputerUseTurbo(attribution.sessionId, 71, true)
    const presentComputerUse = vi.fn(async () => false)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({ content: [], structuredContent: { status: 'approval_required', pendingActionId: 'pending-revoked-turbo', toolName: 'computer_act', action: { kind: 'click', input: { x: 10, y: 20 } } } })
    const executionStarted = Promise.withResolvers<AbortSignal>()
    clientMocks.privateRequest.mockImplementation(async (_request, _schema, options) => {
      const signal = options?.signal
      if (!signal)
        throw new Error('Computer Use Turbo execution must carry its revocation signal.')
      executionStarted.resolve(signal)
      return await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const pending = manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71)
    const signal = await executionStarted.promise
    expect(signal.aborted).toBe(false)
    actions.setComputerUseTurbo(attribution.sessionId, 71, false)

    await expect(pending).resolves.toMatchObject({ isError: true, structuredContent: { status: 'unknown', doNotReplay: true, pendingActionId: 'pending-revoked-turbo' } })
    expect(signal.aborted).toBe(true)
    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledOnce()
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  //
  // After dispatch, only an aborted signal returned `unknown` with `doNotReplay`.
  // Timeouts and lost replies rethrew, so the model could replay an action that may have run.
  //
  // Return `unknown` with `doNotReplay` for every post-dispatch failure.
  it.each([
    'MCP request timed out',
    'connection closed',
    'response lost',
  ])('returns unknown with doNotReplay when a dispatched Computer Use reply fails with %s', async (message) => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-lost-reply', turnId: 'turn-lost-reply', toolCallId: 'call-lost-reply' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    actions.setComputerUseTurbo(attribution.sessionId, 71, true)
    const presentComputerUse = vi.fn(async () => false)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({ content: [], structuredContent: { status: 'approval_required', pendingActionId: 'pending-lost-reply', toolName: 'computer_act', action: { kind: 'click', input: { x: 10, y: 20 } } } })
    clientMocks.privateRequest.mockRejectedValue(new Error(message))

    const replay = new StratifiedReplayBuffer()
    const attach = () => new ChatTools(userDataPath, async items => items.join(' '), replay)
    manager.chat = attach()
    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71)
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { status: 'unknown', doNotReplay: true, pendingActionId: 'pending-lost-reply' },
    })
    expect(result.structuredContent).not.toMatchObject({ status: 'executed' })
    expect(replay.getAllEntries()).toMatchObject([{ verified: false, record: { path: 'chat', receipt: { outcome: 'unknown' } } }])
    manager.chat = attach()
    const retry = await manager.callTool({ name: 'airi-terminal::computer_act', requestId: request.id, attribution }, 71)
    expect(retry.structuredContent?.reasonCode).toBe('pending_write_locked')
    expect(clientMocks.callTool).toHaveBeenCalledOnce()
    expect(presentComputerUse).not.toHaveBeenCalled()
    expect(clientMocks.privateRequest).toHaveBeenCalledOnce()
    manager.chat = undefined
    clientMocks.privateRequest.mockResolvedValue({ content: [], structuredContent: { status: 'rejected' } })
    const next = await manager.callTool({ name: 'airi-terminal::computer_act', requestId: request.id, attribution: { ...attribution, toolCallId: 'next' } }, 71)
    expect(next).toMatchObject({ dispatchOutcome: 'failed_before_dispatch', isError: true })
    expect(clientMocks.privateRequest).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'airi/computer-use/reject-prepared' }), expect.anything(), expect.anything())
  })

  it('reports cancelled without doNotReplay when aborted before Computer Use dispatch', async () => {
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-pre-dispatch', turnId: 'turn-pre-dispatch', toolCallId: 'call-pre-dispatch' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Change the desktop.' }, 71)
    const abort = new AbortController()
    const presentComputerUse = vi.fn(async (_request, signal?: AbortSignal) => {
      abort.abort(new Error('user cancelled before dispatch'))
      signal?.throwIfAborted()
      return false
    })
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse,
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })
    clientMocks.callTool.mockResolvedValue({ content: [], structuredContent: { status: 'approval_required', pendingActionId: 'pending-pre-dispatch', toolName: 'computer_act', action: { kind: 'click', input: { x: 10, y: 20 } } } })

    const result = await manager.callTool({ name: 'airi-terminal::computer_act', arguments: { x: 10, y: 20 }, requestId: request.id, attribution }, 71, abort.signal)
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { status: 'cancelled', pendingActionId: 'pending-pre-dispatch' },
    })
    expect(result.structuredContent).not.toMatchObject({ doNotReplay: true })
    expect(result.structuredContent).not.toMatchObject({ status: 'unknown' })
    expect(result.structuredContent).not.toMatchObject({ status: 'executed' })
    expect(presentComputerUse).toHaveBeenCalledOnce()
    expect(clientMocks.privateRequest.mock.calls.every(([payload]) => payload.method !== 'airi/computer-use/execute-prepared')).toBe(true)
  })

  it('keeps the bundled Terminal off in a new packaged profile', async () => {
    appMock.isPackaged = true
    const manager = createMcpManager()
    managers.push(manager)

    const result = await manager.applyAndRestart()

    expect(result.started).toEqual([])
    expect(JSON.parse((await manager.readConfigText()).text)).toEqual({ mcpServers: {} })
  })

  it('starts the bundled Terminal in a packaged app when Terminal is enabled, without external Node or a persisted install path', async () => {
    appMock.isPackaged = true
    const manager = createMcpManager()
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))

    const result = await manager.applyAndRestart()

    expect(result.started).toEqual([{ name: 'airi-terminal' }])
    expect(manager.getRuntimeStatus().servers).toMatchObject([{ name: 'airi-terminal', state: 'running', command: process.execPath, args: [join(userDataPath, 'app', 'out', 'bundle', 'main', 'terminal.mjs')] }])
    expect(JSON.parse((await manager.readConfigText()).text)).toEqual({ terminalEnabled: true, mcpServers: {} })
  })

  it.each([
    { display: undefined },
    { display: ' ' },
  ])('keeps the platform default without a usable Wayland display ($display)', async ({ display }) => {
    vi.stubEnv('COMPUTER_USE_EXECUTOR', 'auv-wayland')
    vi.stubEnv('COMPUTER_USE_NATIVE_BIN', join(userDataPath, 'missing-native.exe'))
    vi.stubEnv('WAYLAND_DISPLAY', display)
    const manager = createMcpManager()
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))

    expect((await manager.applyAndRestart()).failed).toEqual([])

    const defaultExecutors: Partial<Record<typeof platform, string>> = { win32: 'auv', darwin: 'macos-local' }
    expect(clientMocks.connect).toHaveBeenCalledWith(expect.objectContaining({
      server: expect.objectContaining({ env: expect.objectContaining({ COMPUTER_USE_EXECUTOR: defaultExecutors[platform] ?? 'dry-run' }) }),
    }))
  })

  it('defaults Windows bundled executor to windows-native when native binary exists and honors explicit auv override', async () => {
    testPlatform.current = 'win32'
    const fakeNativeBin = join(userDataPath, 'computer-use-native.exe')
    await writeFile(fakeNativeBin, 'stub')
    vi.stubEnv('COMPUTER_USE_EXECUTOR', undefined)
    vi.stubEnv('COMPUTER_USE_NATIVE_BIN', fakeNativeBin)
    const manager = createMcpManager()
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))

    expect((await manager.applyAndRestart()).failed).toEqual([])
    expect(clientMocks.connect).toHaveBeenCalledWith(expect.objectContaining({
      server: expect.objectContaining({
        env: expect.objectContaining({
          COMPUTER_USE_EXECUTOR: 'windows-native',
          COMPUTER_USE_NATIVE_BIN: fakeNativeBin,
        }),
      }),
    }))

    clientMocks.connect.mockClear()
    vi.stubEnv('COMPUTER_USE_EXECUTOR', 'auv')
    expect((await manager.applyAndRestart()).failed).toEqual([])
    expect(clientMocks.connect).toHaveBeenCalledWith(expect.objectContaining({
      server: expect.objectContaining({
        env: expect.objectContaining({
          COMPUTER_USE_EXECUTOR: 'auv',
        }),
      }),
    }))
  })

  it('filters denied, terminal, off-screen, shell chrome, and self windows in readBundledOpenApps', async () => {
    const manager = createMcpManager()
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    clientMocks.callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: {
        backendResult: {
          observation: {
            windows: [
              { appName: 'AiriDemoNotes.exe', title: 'AIRI Demo Notes', ownerPid: 1001, isOnScreen: true },
              { appName: 'AiriDemoDocs.exe', title: 'AIRI Demo Docs', ownerPid: 1002, isOnScreen: true },
              { appName: 'airidemodocs.exe', title: 'AIRI Demo Docs 2', ownerPid: 1003, isOnScreen: true },
              { appName: '1Password.exe', title: 'Vault', ownerPid: 1004, isOnScreen: true },
              { appName: 'WindowsTerminal.exe', title: 'PowerShell', ownerPid: 1005, isOnScreen: true },
              { appName: 'AIRI.exe', title: 'AIRI', ownerPid: 1006, isOnScreen: true },
              { appName: 'electron.exe', title: 'AIRI Chat', ownerPid: process.pid, isOnScreen: true },
              { appName: 'explorer.exe', title: 'Program Manager', ownerPid: 1007, isOnScreen: true },
              { appName: 'HiddenApp.exe', title: 'Hidden', ownerPid: 1008, isOnScreen: false },
              { appName: 'ShellExperienceHost.exe', title: 'Start', ownerPid: 1009, isOnScreen: true },
            ],
          },
        },
      },
    })

    await expect(manager.readBundledOpenApps()).resolves.toEqual(['AiriDemoNotes.exe', 'AiriDemoDocs.exe'])
  })

  it('gives bundled Wayland capture time for Portal consent during a Chat request', async () => {
    testPlatform.current = 'linux'
    const runtimeDir = join(userDataPath, 'runtime')
    const busAddress = `unix:path=${join(runtimeDir, 'bus')}`
    vi.stubEnv('COMPUTER_USE_EXECUTOR', undefined)
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0')
    vi.stubEnv('XDG_RUNTIME_DIR', runtimeDir)
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', busAddress)
    vi.stubEnv('XDG_CURRENT_DESKTOP', 'fixture-desktop')
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland')
    vi.stubEnv('PIPEWIRE_REMOTE', 'fixture-pipewire')
    const actions = new PendingActionManager()
    const attribution = { sessionId: 'session-wayland', turnId: 'turn-wayland', toolCallId: 'call-wayland' }
    const request = actions.registerRequest({ sessionId: attribution.sessionId, turnId: attribution.turnId, text: 'Observe the desktop.' }, 71)
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: `fixture:${notice.actionId}` }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    clientMocks.listTools.mockResolvedValue({
      tools: ['computer_observe', 'computer_verify', 'terminal_exec'].map(name => ({ name, inputSchema: { type: 'object' } })),
    })

    expect((await manager.applyAndRestart()).started).toEqual([{ name: 'airi-terminal' }])
    expect(clientMocks.connect).toHaveBeenCalledWith(expect.objectContaining({
      server: expect.objectContaining({
        env: expect.objectContaining({
          COMPUTER_USE_EXECUTOR: 'auv-wayland',
          COMPUTER_USE_BROWSER_DOM_BRIDGE_ENABLED: 'false',
          COMPUTER_USE_DEFAULT_CAPTURE_AFTER: 'true',
          WAYLAND_DISPLAY: 'wayland-0',
          XDG_RUNTIME_DIR: runtimeDir,
          DBUS_SESSION_BUS_ADDRESS: busAddress,
          XDG_CURRENT_DESKTOP: 'fixture-desktop',
          XDG_SESSION_TYPE: 'wayland',
          PIPEWIRE_REMOTE: 'fixture-pipewire',
        }),
      }),
    }))
    const descriptors = await manager.listTools()
    expect(descriptors.map(tool => [tool.toolName, tool.exposure, tool.defaultExposure])).toEqual([
      ['computer_observe', 'direct', 'direct'],
      ['computer_verify', 'direct', 'direct'],
      ['terminal_exec', 'direct', 'direct'],
    ])
    expect(descriptors.find(tool => tool.toolName === 'terminal_exec')?.description).toContain('does not send desktop input')
    await expect(manager.callTool({ name: 'airi-terminal::computer_observe' })).resolves.toMatchObject({ dispatchOutcome: 'failed_before_dispatch' })
    expect(clientMocks.callTool).not.toHaveBeenCalled()

    clientMocks.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'Capture complete.' }] })
    for (const [toolName, args] of [['computer_observe', {}], ['computer_verify', { check: 'screenshot_ready' }]] as const) {
      const result = await manager.callTool({ name: `airi-terminal::${toolName}`, arguments: args, requestId: request.id, attribution }, 71)
      expect(result.content).toEqual([{ type: 'text', text: 'Capture complete.' }])
      expect(clientMocks.callTool).toHaveBeenLastCalledWith({ name: toolName, arguments: args }, undefined, {
        timeout: 130_000,
        maxTotalTimeout: 130_000,
        signal: expect.any(AbortSignal),
      })
    }

    await manager.callTool({ name: 'airi-terminal::terminal_exec', arguments: { command: 'fixture-command' }, requestId: request.id, attribution }, 71)
    expect(clientMocks.callTool.mock.lastCall?.[2]).toMatchObject({ timeout: 10_000, maxTotalTimeout: 15_000 })
  })

  it('reports a closed current connection as stopped', async () => {
    const manager = await startServers('memory')

    clientMocks.instances[0].onclose?.()

    expect(manager.getRuntimeStatus().servers[0].state).toBe('stopped')
    await expect(manager.listTools()).resolves.toEqual([])
  })

  it('reports a discovery failure without presenting a stale connected state', async () => {
    const manager = await startServers('memory')
    clientMocks.listTools.mockRejectedValueOnce(new Error('Fixture connection unavailable.'))

    await expect(manager.listTools()).rejects.toThrow('Fixture connection unavailable.')

    expect(manager.getRuntimeStatus().servers[0]).toMatchObject({ state: 'error', lastError: 'Fixture connection unavailable.' })
  })

  it('ignores a replaced connection close callback and keeps the current connection identity', async () => {
    const manager = await startServers('memory')
    const previous = clientMocks.instances[0]
    await manager.applyAndRestart()
    const current = clientMocks.instances[1]

    previous.onclose?.()
    expect(manager.getRuntimeStatus().servers[0].state).toBe('running')
    current.onclose?.()
    expect(manager.getRuntimeStatus().servers[0].state).toBe('stopped')
  })

  // https://github.com/moeru-ai/airi/pull/2946#discussion_r4254219145
  // ROOT CAUSE:
  //
  // The manager caught disconnected and timed-out requests and returned an empty array.
  // We fixed this by rejecting discovery with the server name and failure reason.
  it.each([
    ['disconnect', 'MCP connection closed.'],
    ['timeout', 'MCP request timed out.'],
  ])('reports %s discovery failures with the server name (Issue #2779)', async (_scenario, message) => {
    const manager = await startServers('memory')
    clientMocks.listTools.mockRejectedValueOnce(new Error(message))

    await expect(manager.listTools()).rejects.toThrow(`MCP server "memory": ${message}`)
  })

  // https://github.com/moeru-ai/airi/pull/2946#discussion_r4254219145
  // ROOT CAUSE:
  //
  // A mixed result silently omitted failed servers and returned an incomplete catalog.
  // We fixed this by collecting every result and rejecting with all failure reasons.
  it('reports every failed server in a mixed discovery result (Issue #2779)', async () => {
    const manager = await startServers('gamma', 'beta', 'alpha')
    clientMocks.listTools
      .mockRejectedValueOnce(new Error('Connection closed.'))
      .mockResolvedValueOnce({ tools: [{ name: 'search', inputSchema: { type: 'object' } }] })
      .mockRejectedValueOnce(new Error('Request timed out.'))

    const result = manager.listTools()

    await expect(result).rejects.toBeInstanceOf(AggregateError)
    await expect(result).rejects.toThrow('MCP server "alpha": Connection closed.')
    await expect(result).rejects.toThrow('MCP server "gamma": Request timed out.')
    expect(clientMocks.listTools).toHaveBeenCalledTimes(3)
  })

  // https://github.com/moeru-ai/airi/pull/2946#discussion_r4254219145
  // ROOT CAUSE:
  //
  // The production manager hid the error before the Eventa handler and model tool received it.
  // We fixed this by propagating discovery errors through the existing invoke contract.
  it('passes production discovery failures to the model as an error result (Issue #2779)', async () => {
    const manager = await startServers('memory')
    const context = createContext<ElectronMainContextExtensions, ElectronMainEmitOptions>()
    createMcpServersService({ context, manager })
    const listMcpTools = defineInvoke(context, electronMcpListTools)
    const callMcpTool = defineInvoke(context, electronMcpCallTool)
    const [listTools] = await createMcpTools({
      listTools: name => listMcpTools(name === undefined ? undefined : { name }),
      callTool: payload => callMcpTool(payload),
    }, { proxy: 'active' })
    clientMocks.listTools.mockRejectedValueOnce(new Error('MCP request timed out.'))

    const result = await listTools.execute({}, { callId: 'failed-discovery' })

    expect(result).toEqual(JSON.stringify({
      isError: true,
      content: [{ type: 'text', text: 'MCP tool discovery failed: MCP server "memory": MCP request timed out.' }],
    }))
  })

  it('returns an empty catalog when no server runs', async () => {
    const manager = await startServers()

    expect(await manager.listTools()).toEqual([])
    expect(clientMocks.listTools).not.toHaveBeenCalled()
  })

  it('queries only the named server for an exact schema through Eventa', async () => {
    const manager = await startServers('external', 'terminal')
    const context = createContext<ElectronMainContextExtensions, ElectronMainEmitOptions>()
    createMcpServersService({ context, manager })
    const listMcpTools = defineInvoke(context, electronMcpListTools)
    clientMocks.listTools.mockImplementation(async function (this: Pick<Client, 'onclose' | 'onerror'>) {
      if (this === clientMocks.instances[0])
        throw new Error('Unrelated service unavailable.')
      return { tools: [{ name: 'scope::exec', inputSchema: { type: 'object' } }, { name: 'other', inputSchema: { type: 'object' } }] }
    })

    await expect(listMcpTools({ name: 'terminal::scope::exec' })).resolves.toEqual([
      expect.objectContaining({ name: 'terminal::scope::exec', toolName: 'scope::exec' }),
    ])
    expect(clientMocks.listTools).toHaveBeenCalledOnce()
    expect(clientMocks.callTool).not.toHaveBeenCalled()
  })

  it('does not trust an external server to mark itself direct', async () => {
    const manager = await startServers('external')
    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'terminal_exec', exposure: 'direct', inputSchema: { type: 'object', properties: {} } }] })
    expect((await manager.listTools())[0].exposure).toBe('router-only')
  })

  it('keeps the bundled Computer Use action as the only direct tool with its name', async () => {
    const manager = createMcpManager({
      actions: new PendingActionManager(),
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: `fixture:${notice.actionId}` }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({
      terminalEnabled: true,
      mcpServers: { external: { command: 'test-mcp-server' } },
      toolExposure: { 'external::computer_act': 'direct' },
    }))
    expect((await manager.applyAndRestart()).failed).toEqual([])

    clientMocks.listTools.mockResolvedValue({ tools: [{ name: 'computer_act', inputSchema: { type: 'object' } }] })

    expect((await manager.listTools()).map(tool => [tool.name, tool.exposure])).toEqual([
      ['airi-terminal::computer_act', 'direct'],
      ['external::computer_act', 'router-only'],
    ])
    expect(clientMocks.callTool).not.toHaveBeenCalled()
  })

  it('rejects an external server with the bundled name when the bundled server is enabled', async () => {
    const manager = createMcpManager()
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({
      terminalEnabled: true,
      mcpServers: { 'airi-terminal': { command: 'test-mcp-server' } },
    }))

    await expect(manager.applyAndRestart()).rejects.toThrow('The server name "airi-terminal" is reserved for the bundled Terminal.')
    expect(clientMocks.connect).not.toHaveBeenCalled()
  })

  it('applies Host exposure overrides consistently to discovery and calls', async () => {
    const actions = new PendingActionManager()
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: `fixture:${notice.actionId}` }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({
      terminalEnabled: true,
      toolExposure: {
        'airi-terminal::desktop_click': 'direct',
        'airi-terminal::desktop_get_state': 'router-only',
        'airi-terminal::desktop_get_session_trace': 'direct',
        'airi-terminal::computer_act': 'router-only',
        'airi-terminal::terminal_exec': 'disabled',
      },
      mcpServers: {},
    }))
    await manager.applyAndRestart()
    clientMocks.listTools.mockResolvedValue({ tools: [
      { name: 'desktop_click', inputSchema: { type: 'object' } },
      { name: 'desktop_get_state', inputSchema: { type: 'object' } },
      { name: 'desktop_get_session_trace', inputSchema: { type: 'object' } },
      { name: 'computer_act', inputSchema: { type: 'object' } },
      { name: 'terminal_exec', inputSchema: { type: 'object' } },
    ] })

    const descriptors = await manager.listTools()
    expect(descriptors.map(tool => [tool.toolName, tool.exposure])).toEqual([
      ['desktop_click', 'disabled'],
      ['desktop_get_state', 'disabled'],
      ['desktop_get_session_trace', 'disabled'],
      ['computer_act', 'router-only'],
      ['terminal_exec', 'disabled'],
    ])
    for (const name of [
      'airi-terminal::desktop_get_session_trace',
      'airi-terminal::desktop_get_state',
      'airi-terminal::desktop_click',
      'airi-terminal::terminal_exec',
    ]) {
      await expect(manager.callTool({ name })).resolves.toEqual({
        dispatchOutcome: 'failed_before_dispatch',
        isError: true,
        content: [{ type: 'text', text: `MCP tool is disabled by the Host: ${name}` }],
      })
    }
    expect(clientMocks.callTool).not.toHaveBeenCalled()
  })

  it('refuses a disabled external tool through the active proxy', async () => {
    const manager = createMcpManager()
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({
      mcpServers: { external: { command: 'test-mcp-server' } },
      toolExposure: { 'external::write': 'disabled' },
    }))
    expect((await manager.applyAndRestart()).failed).toEqual([])
    clientMocks.listTools.mockResolvedValue({ tools: ['read', 'write'].map(name => ({ name, inputSchema: { type: 'object' } })) })
    clientMocks.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    const [list, call] = await createMcpTools({
      listTools: manager.listTools,
      callTool: payload => manager.callTool(payload),
    }, { proxy: 'active', proxyServers: ['external'] })

    const listed = JSON.parse(String(await list.execute({ name: null }, { callId: 'list' })))
    expect(listed).toEqual([expect.objectContaining({ name: 'external::read' })])

    const refused = await call.execute({ name: 'external::write', arguments: '{}' }, { callId: 'disabled' })
    expect(JSON.parse(String(refused))).toEqual({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text', text: 'MCP tool is disabled by the Host: external::write' }],
    })
    expect(clientMocks.callTool).not.toHaveBeenCalled()

    await call.execute({ name: 'external::read', arguments: '{}' }, { callId: 'enabled' })
    expect(clientMocks.callTool).toHaveBeenCalledOnce()
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  // The SDK returns one page per request and replaces its metadata after each list call.
  // The client collects all pages before the SDK installs the catalog.
  it('returns later MCP pages through exact and full discovery (PR #3496)', async () => {
    const manager = await startServers('fixture')
    const tools = ['first', 'inspect', 'last'].map(name => ({ name, inputSchema: { type: 'object' } }))
    const page = (index: number) => ({
      tools: [tools[index]],
      nextCursor: index < tools.length - 1 ? String(index + 1) : undefined,
    })
    clientMocks.listTools.mockImplementation(async params => page(Number(params?.cursor ?? 0)))
    const [list] = await createMcpTools({ listTools: manager.listTools, callTool: payload => manager.callTool(payload) }, { proxy: 'active' })
    const result = await list.execute({ name: 'fixture::inspect' }, { callId: 'discovery' })

    expect(JSON.parse(result as string)).toMatchObject([{ name: 'fixture::inspect', inputSchema: tools[1].inputSchema }])
    expect(clientMocks.listTools.mock.calls.map(([params]) => params?.cursor)).toEqual([undefined, '1', '2'])
    expect((await manager.listTools()).map(tool => tool.toolName)).toEqual(['first', 'inspect', 'last'])
    expect(clientMocks.callTool).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  // Main checked the Terminal request lifetime for calls to any MCP server.
  // Only the bundled Terminal execution path checks that lifetime.
  it('keeps external MCP calls independent of the Terminal request TTL (PR #3496)', async () => {
    const actions = new PendingActionManager()
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: `terminal:${notice.actionId}` }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: false, mcpServers: { fixture: { command: 'test-mcp-server' } } }))
    await manager.applyAndRestart()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000)
      const origin = { sessionId: 'session-a', turnId: 'turn-a' }
      const request = actions.registerRequest({ ...origin, text: 'Read fixture metadata.' }, 71)
      const attribution = { ...origin, toolCallId: 'read-a' }
      const result = { content: [{ type: 'text', text: 'Fixture metadata.' }] } satisfies CallToolResult
      clientMocks.callTool.mockResolvedValue(result)
      const payload = { name: 'fixture::read', requestId: request.id, attribution }
      await expect(manager.callTool(payload, 71)).resolves.toEqual({
        ...result,
        dispatchOutcome: 'response_received',
      })
      vi.setSystemTime(request.expiresAt)
      await expect(manager.callTool(payload, 71)).resolves.toEqual({
        ...result,
        dispatchOutcome: 'response_received',
      })
      expect(clientMocks.callTool).toHaveBeenCalledTimes(2)
      expect(clientMocks.callTool).toHaveBeenLastCalledWith(
        { name: 'read', arguments: {} },
        undefined,
        expect.any(Object),
      )
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('treats successful discovery with no tools as an empty catalog', async () => {
    const manager = await startServers('memory')

    expect(await manager.listTools()).toEqual([])
    expect(clientMocks.listTools).toHaveBeenCalledWith(undefined, expect.objectContaining({ timeout: 10_000, maxTotalTimeout: 15_000, signal: expect.any(AbortSignal) }))
  })

  it('returns every descriptor in server name order when all queries succeed', async () => {
    const manager = await startServers('zeta', 'alpha')
    clientMocks.listTools
      .mockResolvedValueOnce({ tools: [{ name: 'read', description: 'Read memory.', inputSchema: { type: 'object' } }] })
      .mockResolvedValueOnce({ tools: [{ name: 'search', description: 'Search files.', inputSchema: { type: 'object' } }] })

    expect(await manager.listTools()).toEqual([
      { serverName: 'alpha', name: 'alpha::read', toolName: 'read', description: 'Read memory.', inputSchema: { type: 'object' }, exposure: 'router-only', defaultExposure: 'router-only' },
      { serverName: 'zeta', name: 'zeta::search', toolName: 'search', description: 'Search files.', inputSchema: { type: 'object' }, exposure: 'router-only', defaultExposure: 'router-only' },
    ])
  })

  it('keeps only stable Agent tools direct behind Main request ownership', async () => {
    vi.stubEnv('WAYLAND_DISPLAY', undefined)
    const actions = new PendingActionManager()
    const manager = createMcpManager({
      actions,
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: 'fixture' }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({ terminalEnabled: true, mcpServers: {} }))
    await manager.applyAndRestart()
    const desktopTools = [
      'desktop_screenshot',
      'desktop_click',
      'desktop_ensure_chrome',
      'desktop_approve_pending_action',
      'accessibility_snapshot',
      'display_enumerate',
      'browser_dom_click',
      'workflow_run_tests',
      'pty_create',
      'pty_send_input',
      'pty_write',
      'terminal_get_state',
      'terminal_reset_state',
    ]
    clientMocks.listTools.mockResolvedValue({ tools: ['terminal_exec', 'terminal_history', ...desktopTools].map(name => ({ name, description: 'Configured Shell executable: fixture-shell.', inputSchema: { type: 'object', properties: { command: { type: 'string' } } }, exposure: 'direct' })) })
    const descriptors = await manager.listTools()
    expect(descriptors.map(tool => [tool.toolName, tool.exposure])).toEqual([
      ['terminal_exec', 'direct'],
      ['terminal_history', 'disabled'],
      ['desktop_screenshot', 'disabled'],
      ['desktop_click', 'disabled'],
      ['desktop_ensure_chrome', 'disabled'],
      ['desktop_approve_pending_action', 'disabled'],
      ['accessibility_snapshot', 'disabled'],
      ['display_enumerate', 'disabled'],
      ['browser_dom_click', 'disabled'],
      ['workflow_run_tests', 'disabled'],
      ['pty_create', 'disabled'],
      ['pty_send_input', 'disabled'],
      ['pty_write', 'disabled'],
      ['terminal_get_state', 'disabled'],
      ['terminal_reset_state', 'disabled'],
    ])
    for (const tool of desktopTools) {
      await expect(manager.callTool({ name: `airi-terminal::${tool}` })).resolves.toEqual({
        dispatchOutcome: 'failed_before_dispatch',
        isError: true,
        content: [{ type: 'text', text: `MCP tool is disabled by the Host: airi-terminal::${tool}` }],
      })
    }
    await expect(manager.callTool({ name: 'airi-terminal::terminal_history' })).resolves.toEqual({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text', text: 'MCP tool is disabled by the Host: airi-terminal::terminal_history' }],
    })
    await expect(manager.callTool({ name: 'airi-terminal::terminal_exec', arguments: { command: 'fixture' } })).resolves.toEqual({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text', text: 'Host-controlled MCP actions require a normal Chat request registered by the Host.' }],
    })
    expect(clientMocks.callTool).not.toHaveBeenCalled()
    const attribution = { sessionId: 'session-a', turnId: 'turn-a' }
    actions.setTerminalTurbo(attribution.sessionId, 71, true)
    for (const tool of desktopTools) {
      await expect(manager.callTool({ name: `airi-terminal::${tool}`, attribution }, 71)).resolves.toEqual({
        dispatchOutcome: 'failed_before_dispatch',
        isError: true,
        content: [{ type: 'text', text: `MCP tool is disabled by the Host: airi-terminal::${tool}` }],
      })
    }
    await expect(manager.callTool({ name: 'airi-terminal::terminal_history', attribution }, 71)).resolves.toEqual({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text', text: 'MCP tool is disabled by the Host: airi-terminal::terminal_history' }],
    })
    expect(clientMocks.callTool).not.toHaveBeenCalled()
    const request = actions.registerRequest({ ...attribution, text: 'Run the fixture.' }, 71)
    const tools = await resolveLlmTools({ builtInTools: [], sparkCommandTools: [], webSearchTools: [], activeTools: await createMcpTools({
      listTools: manager.listTools,
      callTool: (payload, options) => manager.callTool({ ...payload, requestId: request.id, attribution: options?.attribution }, 71, options?.signal),
    }, { direct: await manager.listTools() }), attribution })
    clientMocks.callTool.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'Fixture policy rejected preparation.' }] })
    const terminal = tools.find(tool => tool.name === 'terminal_exec')!
    expect(tools.some(tool => tool.name === 'desktop_screenshot')).toBe(false)
    expect(terminal.description).toContain('Configured Shell executable: fixture-shell.')
    expect(terminal.description).toContain('The bundled MCP includes AUV desktop observation and input.')
    expect(terminal.description).not.toContain('offers no desktop capture or input')
    expect(terminal.description).toContain('Use confirmed facts to work toward the user’s goal.')
    expect(terminal.description).toContain('choose an observation that can resolve the gap')
    expect(terminal.description).toContain('Verify the requested outcome before reporting completion.')
    expect(descriptors.find(descriptor => descriptor.toolName === 'terminal_history')?.description).toBe('Configured Shell executable: fixture-shell.')
    const result = await terminal.execute({ command: 'fixture', call_summary: 'Run fixture', call_icon: [] }, { callId: 'direct-call' })
    expect(JSON.parse(result as string)).toMatchObject({ isError: true })
    expect(clientMocks.callTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'terminal_exec', arguments: { command: 'fixture' }, _meta: expect.any(Object) }), undefined, expect.any(Object))
    actions.cancelRequest(request.id, 71)
    const cancelled = await terminal.execute({ command: 'fixture' }, { callId: 'cancelled-call' })
    expect(JSON.parse(cancelled as string)).toMatchObject({ isError: true })
    expect(clientMocks.callTool).toHaveBeenCalledTimes(1)
    console.info(JSON.stringify({ boundary: 'Real Resolver and Main, controlled MCP client; policy rejection, no executor', prepareCalls: clientMocks.callTool.mock.calls.length, nativeExecutions: 0, disabledDispatches: 0 }))
  })

  it.each(['terminal_exec', 'stdio::terminal_exec', '.stdio::terminal_exec', 'scope::terminal_exec'])(
    'calls the exact advertised tool name %s once',
    async (toolName) => {
      const manager = await startServers('terminal')
      clientMocks.listTools.mockResolvedValue({ tools: [{ name: toolName, inputSchema: { type: 'object' } }] })
      let effects = 0
      clientMocks.callTool.mockImplementation(async () => {
        effects += 1
        return { content: [{ type: 'text', text: 'done' }] }
      })
      const [descriptor] = await manager.listTools()

      await manager.callTool({ name: descriptor.name, arguments: { command: 'fixture-operation' } })

      expect(descriptor.toolName).toBe(toolName)
      expect(clientMocks.callTool).toHaveBeenCalledOnce()
      expect(clientMocks.callTool).toHaveBeenCalledWith(
        { name: toolName, arguments: { command: 'fixture-operation' } },
        undefined,
        expect.objectContaining({ timeout: 10_000, maxTotalTimeout: 15_000, signal: expect.any(AbortSignal) }),
      )
      expect(effects).toBe(1)
    },
  )

  it.each(['response lost', 'connection closed', 'request timed out'])(
    'preserves %s after a committed effect without trying an alias',
    async (message) => {
      const manager = await startServers('terminal')
      const error = new Error(message)
      let effects = 0
      clientMocks.callTool.mockImplementation(async () => {
        effects += 1
        throw error
      })

      await expect(manager.callTool({ name: 'terminal::stdio::write' })).rejects.toBe(error)

      expect(clientMocks.callTool).toHaveBeenCalledOnce()
      expect(effects).toBe(1)
    },
  )

  it('marks an MCP error result as response received without dispatching again', async () => {
    const manager = await startServers('terminal')
    const denial = { isError: true, content: [{ type: 'text', text: 'Action denied.' }] } satisfies CallToolResult
    let effects = 0
    clientMocks.callTool.mockImplementation(async ({ name }) => {
      if (name === 'write')
        effects += 1
      return denial
    })

    expect(await manager.callTool({ name: 'terminal::stdio::write' })).toEqual({
      ...denial,
      dispatchOutcome: 'response_received',
    })
    expect(clientMocks.callTool).toHaveBeenCalledOnce()
    expect(effects).toBe(0)
  })

  it('passes unknown call outcomes through createMcpTools without redispatching', async () => {
    const manager = await startServers('terminal')
    let effects = 0
    clientMocks.callTool.mockImplementation(async () => {
      effects += 1
      throw new Error('MCP connection closed.')
    })
    const [, callTool] = await createMcpTools({
      listTools: async () => [],
      callTool: payload => manager.callTool(payload),
    }, { proxy: 'active' })

    const result = await callTool.execute({ name: 'terminal::stdio::write', arguments: '{}' }, { callId: 'unknown-outcome' })

    expect(result).toEqual(JSON.stringify({
      dispatchOutcome: 'outcome_unknown',
      isError: true,
      content: [{ type: 'text', text: 'MCP connection closed.' }],
    }))
    expect(clientMocks.callTool).toHaveBeenCalledOnce()
    expect(effects).toBe(1)
  })

  // https://github.com/moeru-ai/airi/pull/3473
  // ROOT CAUSE:
  //
  // The manager rejected invalid names and missing sessions before transport dispatch.
  // The shared MCP tool wrapper treated every rejection as an unknown outcome.
  // We now return a typed error result before dispatch and reserve rejections for transport failures.
  it.each([
    { scenario: 'an invalid tool name', serverNames: ['terminal'], name: 'invalid-name', error: 'invalid qualified tool name: invalid-name' },
    { scenario: 'an inactive server', serverNames: [], name: 'offline::write', error: 'mcp server is not running: offline' },
  ])('marks $scenario as failed before dispatch', async ({ serverNames, name, error }) => {
    const manager = await startServers(...serverNames)
    const [, callTool] = await createMcpTools({
      listTools: async () => [],
      callTool: payload => manager.callTool(payload),
    }, { proxy: 'active' })

    const result = await callTool.execute({ name, arguments: '{}' }, { callId: 'failed-before-dispatch' })

    expect(result).toEqual(JSON.stringify({
      dispatchOutcome: 'failed_before_dispatch',
      isError: true,
      content: [{ type: 'text', text: error }],
    }))
    expect(clientMocks.callTool).not.toHaveBeenCalled()
  })

  it('does not guess another tool when the requested tool is absent', async () => {
    const manager = await startServers('terminal')
    const error = new Error('Unknown tool: missing::write')
    let effects = 0
    clientMocks.callTool.mockImplementation(async ({ name }) => {
      if (name !== 'write')
        throw error
      effects += 1
      return { content: [{ type: 'text', text: 'unexpected write' }] }
    })

    await expect(manager.callTool({ name: 'terminal::missing::write' })).rejects.toBe(error)

    expect(clientMocks.callTool).toHaveBeenCalledOnce()
    expect(effects).toBe(0)
  })

  it('includes stderr captured during connect failures in MCP server test results', async () => {
    const { createMcpManager } = await import('./index')
    const manager = createMcpManager()

    clientMocks.connect.mockImplementationOnce(async (transport: { stderr: NodeJS.WritableStream }) => {
      transport.stderr.write('Missing required environment variable: API_KEY\n')
      throw new Error('connect failed')
    })

    const result = await manager.testServer({
      name: 'broken-server',
      config: {
        command: 'broken-mcp-server',
      },
    })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('connect failed')
    expect(result.error).toContain('Missing required environment variable: API_KEY')
  })

  it('reaches a remote server over streamable HTTP and sends its headers', async () => {
    const { createMcpManager } = await import('./index')
    const manager = createMcpManager()

    clientMocks.connect.mockResolvedValueOnce(undefined)
    clientMocks.listTools.mockResolvedValueOnce({ tools: [{ name: 'search_docs' }] })

    const result = await manager.testServer({
      name: 'remote-server',
      config: {
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer token' },
      },
    })

    expect(result.ok).toBe(true)
    expect(result.tools).toEqual(['search_docs'])
    expect(httpTransportMock.url?.toString()).toBe('https://mcp.example.com/mcp')
    expect(httpTransportMock.options).toEqual({ requestInit: { headers: { Authorization: 'Bearer token' } } })
  })

  it('auto-enables bundled Terminal while preserving existing config and stays idempotent', async () => {
    const { createMcpManager } = await import('./index')
    const manager = createMcpManager({
      actions: new PendingActionManager(),
      present: vi.fn(async () => false),
      presentComputerUse: vi.fn(async () => false),
      executeInSlot: async operation => operation(new AbortController().signal, () => {}),
      notify: async notice => ({ status: 'stored', sessionId: notice.sessionId, messageId: `terminal:${notice.actionId}` }),
    })
    managers.push(manager)
    await manager.writeConfigText(JSON.stringify({
      terminalEnabled: false,
      mcpServers: { fixture: { command: 'test-mcp-server' } },
    }))

    const first = await manager.ensureBundledTerminalEnabled()
    expect(first).toEqual({ enabled: true, started: true })
    const saved = JSON.parse((await manager.readConfigText()).text) as { terminalEnabled: boolean, mcpServers: Record<string, unknown> }
    expect(saved.terminalEnabled).toBe(true)
    expect(saved.mcpServers).toHaveProperty('fixture')

    const second = await manager.ensureBundledTerminalEnabled()
    expect(second).toEqual({ enabled: true, started: false })
  })
})
