import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import type { ComputerUseServerRuntime } from './runtime'

import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CdpBridge } from '../browser-dom/cdp-bridge'
import { createDryRunExecutor } from '../executors/dry-run'
import { ComputerUseSession } from '../session'
import { RunStateManager } from '../state'
import { createTestConfig } from '../test-fixtures'
import { registerDesktopGroundingTools } from './register-desktop-grounding'

const { captureDesktopGroundingMock } = vi.hoisted(() => ({
  captureDesktopGroundingMock: vi.fn(),
}))

vi.mock('../desktop-grounding', async () => {
  const actual = await vi.importActual<typeof import('../desktop-grounding')>('../desktop-grounding')
  return {
    ...actual,
    captureDesktopGrounding: captureDesktopGroundingMock,
  }
})

type ToolHandler = (args: Record<string, unknown>, extra: { signal: AbortSignal }) => Promise<CallToolResult>

function createMockServer() {
  const handlers = new Map<string, ToolHandler>()

  return {
    server: {
      tool(name: string, _summary: string, _schema: unknown, handler: ToolHandler) {
        handlers.set(name, handler)
        return { disable: vi.fn() }
      },
    } as unknown as McpServer,
    toolNames: () => [...handlers.keys()],
    async invoke(name: string, args: Record<string, unknown> = {}) {
      const handler = handlers.get(name)
      if (!handler) {
        throw new Error(`Missing registered tool: ${name}`)
      }

      return await handler(args, { signal: new AbortController().signal })
    },
  }
}

function createRuntime() {
  const config = createTestConfig()
  const runtime = {
    config,
    stateManager: new RunStateManager(),
    cdpBridgeManager: {
      getStatus: vi.fn().mockReturnValue({ connected: false }),
      ensureBridge: vi.fn(),
    },
    chromeSessionManager: {
      getSessionInfo: vi.fn().mockReturnValue(undefined),
    },
    browserDomBridge: {},
    executor: createDryRunExecutor(config),
    session: {
      setLastScreenshot: vi.fn(),
    },
    desktopSessionController: {
      getSession: vi.fn().mockReturnValue(undefined),
      getSessionInfo: vi.fn().mockReturnValue(undefined),
      touch: vi.fn(),
      ensureControlledAppInForeground: vi.fn(),
    },
  } as unknown as ComputerUseServerRuntime

  const executeAction = vi.fn().mockResolvedValue({
    content: [{ type: 'text', text: 'executed' }],
  })

  return { runtime, executeAction }
}

describe('registerDesktopGroundingTools', () => {
  beforeEach(() => {
    captureDesktopGroundingMock.mockReset()
  })

  it('registers only the stable desktop entrypoints', async () => {
    const { runtime, executeAction } = createRuntime()
    const { server, toolNames, invoke } = createMockServer()

    registerDesktopGroundingTools({ server, runtime, executeAction })

    expect(toolNames()).toEqual(['computer_observe', 'computer_act', 'computer_verify'])
    await expect(invoke('desktop_observe')).rejects.toThrow('Missing registered tool: desktop_observe')
    await expect(invoke('desktop_click_target')).rejects.toThrow('Missing registered tool: desktop_click_target')
  })

  it('routes grounded clicks through computer_act and the action executor', async () => {
    const { runtime, executeAction } = createRuntime()

    const { server, invoke } = createMockServer()

    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_act', {
      action: 'click',
      targetId: 't_0',
      clickCount: 2,
      button: 'right',
    })

    expect(result.isError).not.toBe(true)
    expect(executeAction).toHaveBeenCalledWith({
      kind: 'desktop_click_target',
      input: {
        candidateId: 't_0',
        clickCount: 2,
        button: 'right',
      },
    }, 'computer_act')
  })

  it('returns observe error content when captureDesktopGrounding fails', async () => {
    const { runtime, executeAction } = createRuntime()
    captureDesktopGroundingMock.mockRejectedValueOnce(new Error('observe boom'))

    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_observe', {})

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      expect.objectContaining({ text: expect.stringContaining('observe boom') }),
    ])
  })

  it('stores grounding snapshot and returns image content', async () => {
    const { runtime, executeAction } = createRuntime()
    captureDesktopGroundingMock.mockResolvedValueOnce({
      snapshotId: 'dg_new',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: 'ZmFrZS1wbmc=',
        mimeType: 'image/png',
        path: '/tmp/shot.png',
        capturedAt: new Date().toISOString(),
        width: 1280,
        height: 720,
        executionTargetMode: 'remote',
        sourceHostName: 'fake-remote',
        sourceDisplayId: ':99',
        sourceSessionTag: 'vm-local-1',
      },
      targetCandidates: [],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)

    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_observe', {})
    const state = runtime.stateManager.getState()

    expect(state.lastGroundingSnapshot?.screenshot.dataBase64).toBe('ZmFrZS1wbmc=')
    expect(runtime.session.setLastScreenshot).toHaveBeenCalledWith(expect.objectContaining({
      path: '/tmp/shot.png',
      executionTargetMode: 'remote',
      sourceHostName: 'fake-remote',
      sourceDisplayId: ':99',
      sourceSessionTag: 'vm-local-1',
    }))
    expect(result.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      expect.objectContaining({
        type: 'image',
        data: 'ZmFrZS1wbmc=',
        mimeType: 'image/png',
      }),
    ])
  })

  it('does not refocus before computer_observe', async () => {
    const { runtime, executeAction } = createRuntime()
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    captureDesktopGroundingMock.mockResolvedValueOnce({
      snapshotId: 'dg_bg',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '/tmp/shot.png',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)

    const result = await invoke('computer_observe', { includeChrome: true })

    expect(result.isError).not.toBe(true)
    expect(runtime.desktopSessionController.ensureControlledAppInForeground).not.toHaveBeenCalled()
    expect(captureDesktopGroundingMock).toHaveBeenCalledOnce()
  })

  it('verifies the last successful Wayland observation without capturing another frame', async () => {
    const { captureDesktopGrounding } = await vi.importActual<typeof import('../desktop-grounding')>('../desktop-grounding')
    captureDesktopGroundingMock.mockImplementation(captureDesktopGrounding)
    const config = createTestConfig({ executor: 'auv-wayland' })
    const { runtime, executeAction } = createRuntime()
    const takeScreenshot = vi.fn().mockResolvedValue({
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pP8WwAAAABJRU5ErkJggg==',
      mimeType: 'image/png',
      path: join(config.screenshotsDir, 'frame.png'),
      capturedAt: '2026-01-01T00:00:00.000Z',
      sourceDisplayId: 'fixture-display',
      placeholder: false,
      width: 1,
      height: 1,
    })
    const executor = {
      ...createDryRunExecutor(config),
      takeScreenshot,
      observeWindows: vi.fn(),
      getForegroundContext: vi.fn(),
      getExecutionTarget: vi.fn(),
    }
    const cdpUrl = 'http://localhost:9333'
    const bridge = new CdpBridge({ cdpUrl, requestTimeoutMs: 1000 })
    const cdpStatus = { connected: true, cdpUrl, pageTitle: 'Fixture page', pageUrl: 'https://example.com/' }
    vi.spyOn(bridge, 'getStatus').mockReturnValue(cdpStatus)
    const collect = vi.spyOn(bridge, 'collectInteractiveElements').mockResolvedValue([{ tag: 'button', text: 'Submit', rect: { x: 1, y: 1, w: 10, h: 10 } }])
    vi.mocked(runtime.cdpBridgeManager.getStatus).mockReturnValue(cdpStatus)
    const ensureBridge = vi.mocked(runtime.cdpBridgeManager.ensureBridge).mockResolvedValue(bridge)
    const server = new McpServer({ name: 'desktop-grounding-fixture', version: '1.0.0' })
    const client = new Client({ name: 'wayland-fixture', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    try {
      registerDesktopGroundingTools({ server, runtime: { ...runtime, config, executor, session: new ComputerUseSession(config) }, executeAction })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const { tools } = await client.listTools()
      expect(tools.map(tool => tool.name).sort()).toEqual(['computer_observe', 'computer_verify'])
      expect(tools.find(tool => tool.name === 'computer_observe')?.inputSchema.properties).toHaveProperty('includeChrome')

      const verify = { name: 'computer_verify', arguments: { check: 'screenshot_ready' } }
      const beforeObservation = CallToolResultSchema.parse(await client.callTool(verify))
      expect(beforeObservation.structuredContent).toMatchObject({ status: 'not_verified', observed: { available: false } })
      expect(takeScreenshot).not.toHaveBeenCalled()

      const observation = CallToolResultSchema.parse(await client.callTool({ name: 'computer_observe', arguments: { includeChrome: false } }))
      expect(observation.content).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/png' }))
      expect(observation.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Windows: unavailable') })
      expect(observation.content[0]).not.toMatchObject({ text: expect.stringContaining('AX tree') })
      expect(observation.structuredContent).toBeUndefined()
      expect(ensureBridge).not.toHaveBeenCalled()

      const success = CallToolResultSchema.parse(await client.callTool(verify))
      expect(success.structuredContent).toEqual({
        status: 'verified',
        check: 'screenshot_ready',
        observed: { available: true, placeholder: false, width: 1, height: 1, capturedAt: '2026-01-01T00:00:00.000Z' },
        businessVerification: expect.objectContaining({ kind: 'business_verification', status: 'verified', check: 'screenshot_ready' }),
      })
      expect(success.content).toEqual([{ type: 'text', text: 'computer_verify: verified' }])
      expect(takeScreenshot).toHaveBeenCalledTimes(1)

      takeScreenshot.mockRejectedValueOnce(new Error('Portal rejected capture'))
      const failedObservation = CallToolResultSchema.parse(await client.callTool({ name: 'computer_observe', arguments: {} }))
      expect(failedObservation.isError).not.toBe(true)
      expect(failedObservation.content).toEqual([{ type: 'text', text: expect.stringContaining('Stale: screenshot') }])
      expect(failedObservation.content[0]).toMatchObject({ text: expect.stringContaining('Chrome page: Fixture page (https://example.com/)') })
      expect(failedObservation.content[0]).toMatchObject({ text: expect.stringContaining('No interactable targets found.') })
      expect(ensureBridge).toHaveBeenCalledExactlyOnceWith(cdpUrl)
      expect(collect).toHaveBeenCalledOnce()
      const afterFailure = CallToolResultSchema.parse(await client.callTool(verify))
      expect(afterFailure.structuredContent).toEqual(success.structuredContent)
      expect(takeScreenshot).toHaveBeenCalledTimes(2)
      expect(executor.observeWindows).not.toHaveBeenCalled()
      expect(executor.getForegroundContext).not.toHaveBeenCalled()
      expect(executor.getExecutionTarget).not.toHaveBeenCalled()
    }
    finally {
      await client.close()
      await server.close()
    }
  })
})
