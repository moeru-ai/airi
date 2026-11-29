import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import type { BusinessVerificationContract } from '../contracts/agent-execution'
import type { ComputerUseServerRuntime } from './runtime'

import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createDryRunExecutor } from '../executors/dry-run'
import { ComputerUseSession } from '../session'
import { RunStateManager } from '../state'
import { createDisplayInfo, createLocalExecutionTarget, createTerminalState, createTestConfig } from '../test-fixtures'
import { writeScreenshotArtifact } from '../utils/screenshot'
import { createExecuteAction } from './action-executor'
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

type ToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>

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

      return await handler(args)
    },
  }
}

function createRuntime(config = createTestConfig()) {
  const session = new ComputerUseSession(config)
  vi.spyOn(session, 'setLastScreenshot')
  const runtime = {
    config,
    session,
    stateManager: new RunStateManager(),
    cdpBridgeManager: {
      getStatus: vi.fn().mockReturnValue({ connected: false }),
      ensureBridge: vi.fn(),
      probeAvailability: vi.fn().mockResolvedValue(undefined),
    },
    terminalRunner: {
      describe: () => ({ kind: 'local-shell-runner', notes: [] }),
      getState: vi.fn().mockReturnValue(createTerminalState()),
    },
    chromeSessionManager: {
      getSessionInfo: vi.fn().mockReturnValue(undefined),
    },
    browserDomBridge: {
      getStatus: vi.fn().mockReturnValue({ connected: false }),
    },
    executor: createDryRunExecutor(config),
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

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  // The full runtime refresh depends on a browser probe. A foreground check needs only the desktop observation.
  it('reports a foreground name match even when a browser probe would fail', async () => {
    const { runtime, executeAction } = createRuntime()
    runtime.cdpBridgeManager.probeAvailability = vi.fn().mockRejectedValue(new Error('Browser probe failed.'))
    runtime.executor.getForegroundContext = vi.fn().mockResolvedValue({
      available: true,
      platform: 'linux',
      appName: 'Example',
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_verify', { check: 'foreground_app', expected: 'example' })

    expect(result.isError).not.toBe(true)
    expect(runtime.cdpBridgeManager.probeAvailability).not.toHaveBeenCalled()
    expect(result.structuredContent).toMatchObject({
      status: 'window_state_matched',
      businessVerification: {
        status: 'unknown',
        evidenceScope: 'window_state',
        windowState: 'matched',
        executionLink: 'absent',
      },
    })
    expect(result.content[0]).toEqual(expect.objectContaining({
      text: expect.stringContaining('does not prove that a task inside the application is complete'),
    }))
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  // A missing foreground value compares unequal to every expected value. An unavailable observation is an error.
  it('reports an error when the foreground window is unavailable', async () => {
    const { runtime, executeAction } = createRuntime()
    runtime.executor.getForegroundContext = vi.fn().mockResolvedValue({
      available: false,
      platform: 'win32',
      unavailableReason: 'No foreground window is available.',
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_verify', { check: 'window_title', expected: 'Example' })

    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({
      status: 'error',
      error: 'No foreground window is available.',
      businessVerification: { status: 'unknown' },
    })
    expect(result.structuredContent?.windowState).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  // A whitespace-only expectation has a nonzero length. The tool requires a value after trimming.
  it('rejects a blank foreground expectation before reading the desktop', async () => {
    const { runtime, executeAction } = createRuntime()
    runtime.executor.getForegroundContext = vi.fn().mockResolvedValue({
      available: true,
      platform: 'win32',
      appName: 'Example',
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_verify', { check: 'foreground_app', expected: '  ' })

    expect(result.structuredContent?.status).toBe('invalid_params')
    expect(runtime.executor.getForegroundContext).not.toHaveBeenCalled()
  })

  it('marks a known execution id as a trace match and an unknown id as caller supplied', async () => {
    const { runtime, executeAction } = createRuntime()
    runtime.executor.getForegroundContext = vi.fn().mockResolvedValue({
      available: true,
      platform: 'linux',
      windowTitle: 'Notes',
    })
    vi.spyOn(runtime.session, 'hasExecutionRecord').mockImplementation(executionId => executionId === 'exec-1')
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const found = await invoke('computer_verify', {
      check: 'window_title',
      expected: 'Notes',
      executionId: 'exec-1',
    })
    const missing = await invoke('computer_verify', {
      check: 'window_title',
      expected: 'Other',
      executionId: 'exec-missing',
    })

    expect(found.structuredContent).toMatchObject({
      status: 'window_state_matched',
      businessVerification: {
        status: 'unknown',
        executionLink: 'record_found',
        windowState: 'matched',
      },
    })
    expect(found.content[0]).toEqual(expect.objectContaining({
      text: expect.stringContaining('does not prove that this observation is the post-state'),
    }))
    expect(missing.structuredContent).toMatchObject({
      status: 'window_state_not_matched',
      businessVerification: {
        status: 'unknown',
        executionLink: 'caller_supplied',
        windowState: 'not_matched',
      },
    })
  })

  it('captures a new screenshot and does not read the previous screenshot', async () => {
    const { runtime, executeAction } = createRuntime()
    runtime.session.getLastScreenshot = vi.fn(() => {
      throw new Error('screenshot_ready must not read the previous screenshot')
    })
    runtime.executor.takeScreenshot = vi.fn().mockResolvedValue(usableScreenshot())
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_verify', { check: 'screenshot_ready' })

    expect(runtime.executor.takeScreenshot).toHaveBeenCalledWith({ label: 'computer_verify' })
    expect(runtime.session.setLastScreenshot).toHaveBeenCalledWith(expect.objectContaining({
      path: 'verify-shot.png',
      capturedAt: '2026-01-02T00:00:00.000Z',
    }))
    expect(result.structuredContent).toMatchObject({
      status: 'window_state_matched',
      observed: { capturedAt: '2026-01-02T00:00:00.000Z', available: true },
      businessVerification: {
        status: 'unknown',
        evidenceScope: 'window_state',
        windowState: 'matched',
        evidenceRef: 'verify-shot.png',
      },
    })
    expect(result.content[0]).toEqual(expect.objectContaining({
      text: expect.stringContaining('does not prove that the picture is the result of an earlier action'),
    }))
    expect(runtime.stateManager.getState().lastScreenshot).toMatchObject({
      path: 'verify-shot.png',
      placeholder: false,
    })
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  // A truncated PNG can still contain dimensions. The screenshot check also needs the final PNG chunk.
  it('does not replace the last screenshot with an unusable capture', async () => {
    const { runtime, executeAction } = createRuntime()
    runtime.stateManager.updateLastScreenshot({
      path: 'previous.png',
      capturedAt: '2026-01-01T00:00:00.000Z',
      placeholder: false,
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })
    const unusable = [
      {
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pP8WwAAAABJRU5ErkJggg==',
        mimeType: 'image/png',
        path: 'placeholder.png',
        capturedAt: '2026-01-02T00:00:00.000Z',
        placeholder: true,
        width: 1,
        height: 1,
      },
      {
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9pP8WwAAAABJRU5ErkJggg==',
        mimeType: 'image/png',
        path: 'one-pixel.png',
        capturedAt: '2026-01-02T00:00:00.000Z',
        placeholder: false,
        width: 8,
        height: 8,
      },
      {
        dataBase64: '',
        mimeType: 'image/png',
        path: 'empty.png',
        capturedAt: '2026-01-02T00:00:00.000Z',
        placeholder: false,
        width: 8,
        height: 8,
      },
      {
        dataBase64: 'YQ==',
        mimeType: 'image/png',
        path: 'text.png',
        capturedAt: '2026-01-02T00:00:00.000Z',
        placeholder: false,
        width: 8,
        height: 8,
      },
      {
        ...usableScreenshot(),
        dataBase64: Buffer.from(usableScreenshot().dataBase64, 'base64').subarray(0, -12).toString('base64'),
      },
    ]
    for (const screenshot of unusable) {
      runtime.executor.takeScreenshot = vi.fn().mockResolvedValue(screenshot)
      const result = await invoke('computer_verify', { check: 'screenshot_ready' })
      expect(result.structuredContent).toMatchObject({
        status: 'window_state_not_matched',
        businessVerification: {
          status: 'unknown',
          windowState: 'not_matched',
          evidenceRef: undefined,
        },
      })
    }
    expect(runtime.session.setLastScreenshot).not.toHaveBeenCalled()
    expect(runtime.stateManager.getState().lastScreenshot).toMatchObject({
      path: 'previous.png',
    })
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  // Concurrent captures can share a timestamp and label. Each capture needs its own file name.
  it('keeps distinct evidence references for captures in the same millisecond', async ({ onTestFinished }) => {
    const screenshotsDir = await mkdtemp(join(tmpdir(), 'airi-verify-captures-'))
    onTestFinished(() => rm(screenshotsDir, { recursive: true, force: true }))
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { runtime, executeAction } = createRuntime()
    runtime.executor.takeScreenshot = ({ label }) => writeScreenshotArtifact({
      label,
      screenshotsDir,
      dataBase64: usableScreenshot().dataBase64,
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const [first, second] = await Promise.all([
      invoke('computer_verify', { check: 'screenshot_ready' }),
      invoke('computer_verify', { check: 'screenshot_ready' }),
    ])

    const firstEvidence = first.structuredContent?.businessVerification as BusinessVerificationContract | undefined
    const secondEvidence = second.structuredContent?.businessVerification as BusinessVerificationContract | undefined
    expect(firstEvidence?.evidenceRef).toEqual(expect.any(String))
    expect(secondEvidence?.evidenceRef).toEqual(expect.any(String))
    expect(firstEvidence?.evidenceRef).not.toBe(secondEvidence?.evidenceRef)
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  //
  // executeAction stored one execution id on the trace and returned another id.
  // computer_verify searched the trace for the returned id, so a real computer_act was caller_supplied.
  //
  // The outcome record and the tool result now share the contract built for that result.
  it('finds the computer_act execution id in the same session trace', async ({ onTestFinished }) => {
    const sessionRoot = await mkdtemp(join(tmpdir(), 'airi-verify-'))
    onTestFinished(() => rm(sessionRoot, { recursive: true, force: true }))
    const config = createTestConfig({
      sessionRoot,
      executor: 'dry-run',
      approvalMode: 'never',
      defaultCaptureAfter: false,
    })
    const { runtime } = createRuntime(config)
    await runtime.session.init()
    runtime.executor.getExecutionTarget = vi.fn().mockResolvedValue(createLocalExecutionTarget())
    runtime.executor.getForegroundContext = vi.fn().mockResolvedValue({
      available: true,
      appName: 'Notes',
      windowTitle: 'Notes',
      platform: 'win32',
    })
    runtime.executor.getDisplayInfo = vi.fn().mockResolvedValue(createDisplayInfo({ platform: 'win32' }))
    runtime.executor.wait = vi.fn().mockResolvedValue({ performed: true, backend: 'dry-run', notes: [] })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({
      server,
      runtime,
      executeAction: createExecuteAction(runtime),
    })

    const acted = await invoke('computer_act', { action: 'wait', durationMs: 0, captureAfter: false })
    const executionId = executionIdFrom(acted)

    const verified = await invoke('computer_verify', {
      check: 'foreground_app',
      expected: 'Notes',
      executionId,
    })

    expect(executionId).toEqual(expect.any(String))
    expect(verified.structuredContent).toMatchObject({
      status: 'window_state_matched',
      businessVerification: {
        status: 'unknown',
        executionLink: 'record_found',
      },
    })
  })
})

function usableScreenshot() {
  return {
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8DwnwGMgRQAH+4D/dJQfRoAAAAASUVORK5CYII=',
    mimeType: 'image/png' as const,
    path: 'verify-shot.png',
    capturedAt: '2026-01-02T00:00:00.000Z',
    placeholder: false,
    width: 2,
    height: 2,
  }
}

function executionIdFrom(result: CallToolResult) {
  const structured = result.structuredContent
  if (!structured || typeof structured !== 'object' || !('execution' in structured))
    return undefined
  const execution = structured.execution
  if (!execution || typeof execution !== 'object' || !('executionId' in execution))
    return undefined
  return typeof execution.executionId === 'string' ? execution.executionId : undefined
}
