import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import type { BusinessVerificationContract } from '../contracts/agent-execution'
import type { ComputerUseServerRuntime } from './runtime'

import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env, execPath } from 'node:process'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CdpBridge } from '../browser-dom/cdp-bridge'
import { createDryRunExecutor } from '../executors/dry-run'
import { createLinuxX11Executor } from '../executors/linux-x11'
import { getRuntimePreflight } from '../preflight'
import { RemoteRunnerClient } from '../runner/client'
import { ComputerUseSession } from '../session'
import { RunStateManager } from '../state'
import { createDisplayInfo, createLocalExecutionTarget, createTerminalState, createTestConfig, samplePngScreenshot } from '../test-fixtures'
import { writeScreenshotArtifact } from '../utils/screenshot'
import { createExecuteAction } from './action-executor'
import { MAX_INLINE_SCREENSHOT_BASE64_BYTES } from './content'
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
    async invoke(name: string, args: Record<string, unknown> = {}, signal = new AbortController().signal) {
      const handler = handlers.get(name)
      if (!handler) {
        throw new Error(`Missing registered tool: ${name}`)
      }

      return await handler(args, { signal })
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
    }, 'computer_act', { executionSignal: expect.any(AbortSignal) })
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

  it('preserves compressed JPEG mimeType and omits oversized inline screenshots (Issue #4039)', async () => {
    const { runtime, executeAction } = createRuntime()
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const jpegSof = Buffer.alloc(11)
    jpegSof[0] = 0xFF
    jpegSof[1] = 0xC0
    jpegSof.writeUInt16BE(9, 2)
    jpegSof[4] = 8
    jpegSof.writeUInt16BE(1080, 5)
    jpegSof.writeUInt16BE(1920, 7)
    jpegSof[9] = 3
    jpegSof[10] = 1
    const jpegBase64 = Buffer.concat([Buffer.from([0xFF, 0xD8]), jpegSof, Buffer.from([0xFF, 0xD9])]).toString('base64')

    captureDesktopGroundingMock.mockResolvedValueOnce({
      snapshotId: 'dg_jpeg',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: jpegBase64,
        mimeType: 'image/jpeg',
        path: '/tmp/shot.jpg',
        capturedAt: new Date().toISOString(),
        width: 1920,
        height: 1080,
      },
      targetCandidates: [],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    })
    const jpegResult = await invoke('computer_observe', {})
    expect(jpegResult.content).toEqual([
      expect.objectContaining({ type: 'text' }),
      { type: 'image', data: jpegBase64, mimeType: 'image/jpeg' },
    ])

    runtime.executor.takeScreenshot = vi.fn().mockResolvedValue({
      dataBase64: jpegBase64,
      mimeType: 'image/jpeg',
      path: '/tmp/verify.jpg',
      width: 1920,
      height: 1080,
      placeholder: false,
      capturedAt: new Date().toISOString(),
    })
    const verifyResult = await invoke('computer_verify', { check: 'screenshot_ready' })
    expect(verifyResult.structuredContent).toMatchObject({ status: 'window_state_matched' })

    captureDesktopGroundingMock.mockResolvedValueOnce({
      snapshotId: 'dg_huge',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: 'A'.repeat(MAX_INLINE_SCREENSHOT_BASE64_BYTES + 4),
        mimeType: 'image/png',
        path: '/tmp/huge.png',
        capturedAt: new Date().toISOString(),
        width: 5120,
        height: 2160,
      },
      targetCandidates: [],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    })
    const hugeResult = await invoke('computer_observe', {})
    expect(hugeResult.content).toHaveLength(1)
    expect(hugeResult.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('/tmp/huge.png'),
    })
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

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  //
  // Action preflight uses the last screenshot delivered by an observation.
  //
  // The metadata-only check replaced that screenshot with its own capture.
  //
  // Keep the previous observation until a tool returns new screen pixels.
  it('keeps an expired AUV observation expired after a metadata-only screenshot check', async ({ onTestFinished }) => {
    const config = createTestConfig({ executor: 'auv' })
    const { runtime, executeAction } = createRuntime(config)
    const executionTarget = createLocalExecutionTarget({ hostName: 'example.com' })
    const foregroundContext = { available: true, appName: 'Example', windowId: 'window-1', platform: 'win32' } as const
    const screenshot = {
      ...samplePngScreenshot(),
      executionTargetMode: executionTarget.mode,
      sourceHostName: executionTarget.hostName,
      sourceWindowId: foregroundContext.windowId,
      sourceSessionTag: config.sessionTag,
    }
    const bounds = { x: 0, y: 0, width: screenshot.width, height: screenshot.height }
    const displayInfo = createDisplayInfo({
      platform: 'win32',
      displays: [{
        displayId: 1,
        isMain: true,
        isBuiltIn: false,
        bounds,
        visibleBounds: bounds,
        scaleFactor: 1,
        pixelWidth: bounds.width,
        pixelHeight: bounds.height,
      }],
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(screenshot.capturedAt))
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const previous = { ...screenshot, path: 'observe-shot.png', capturedAt: '2026-01-01T00:00:00.000Z' }
    captureDesktopGroundingMock.mockResolvedValueOnce({
      snapshotId: 'dg_previous',
      capturedAt: previous.capturedAt,
      foregroundApp: foregroundContext.appName,
      windows: [],
      screenshot: previous,
      targetCandidates: [],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    })
    runtime.executor.takeScreenshot = vi.fn().mockResolvedValue(screenshot)
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })
    const observed = await invoke('computer_observe')
    expect(observed.content).toContainEqual(expect.objectContaining({ type: 'image', data: previous.dataBase64 }))
    const preflight = () => getRuntimePreflight({
      config,
      displayInfo,
      executionTarget,
      foregroundContext,
      lastScreenshot: runtime.session.getLastScreenshot(),
    })
    const staleIssues = preflight().mutationReadinessIssues
    expect(staleIssues).toEqual([expect.stringContaining('older than 60 seconds')])
    const getLastScreenshot = vi.spyOn(runtime.session, 'getLastScreenshot')

    const result = await invoke('computer_verify', { check: 'screenshot_ready' })

    expect(runtime.executor.takeScreenshot).toHaveBeenCalledWith({
      label: 'computer_verify',
      preserveRunnerTaint: true,
    }, { signal: expect.any(AbortSignal) })
    expect(getLastScreenshot).not.toHaveBeenCalled()
    expect(preflight().mutationReadinessIssues).toEqual(staleIssues)
    expect(runtime.session.getLastScreenshot()?.path).toBe(previous.path)
    expect(runtime.stateManager.getState().lastScreenshot?.path).toBe(previous.path)
    expect(result.content).toEqual([expect.objectContaining({ type: 'text' })])
    expect(result.structuredContent).toMatchObject({
      status: 'window_state_matched',
      observed: { capturedAt: screenshot.capturedAt },
      businessVerification: {
        status: 'unknown',
        evidenceScope: 'window_state',
        windowState: 'matched',
        evidenceRef: 'verify-shot.png',
      },
    })
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  //
  // A capture cleared runner taint even when the tool returned only metadata.
  //
  // Preserve taint during verification. A new observation can restore action readiness.
  it('keeps the Linux runner tainted after a metadata-only screenshot check', async ({ onTestFinished }) => {
    const screenshotsDir = await mkdtemp(join(tmpdir(), 'airi-verify-'))
    onTestFinished(() => rm(screenshotsDir, { force: true, recursive: true }))
    const config = createTestConfig({
      executor: 'linux-x11',
      screenshotsDir,
      remoteSshHost: 'example.com',
      requireCoordinateAlignmentForMutatingActions: false,
    })
    const { runtime, executeAction } = createRuntime(config)
    const fakeRunner = fileURLToPath(new URL('../../fixtures/fake-runner.mjs', import.meta.url))
    const client = new RemoteRunnerClient(config, {
      transportFactory: () => ({
        command: execPath,
        args: [fakeRunner],
        env: { ...env, FAKE_RUNNER_HOST_NAME: 'example.com', FAKE_RUNNER_CLOSE_ON_MUTATION: '1' },
      }),
    })
    onTestFinished(() => client.close())
    runtime.executor = createLinuxX11Executor(config, { client })
    captureDesktopGroundingMock.mockImplementation(async () => {
      const screenshot = await runtime.executor.takeScreenshot({ label: 'desktop_observe' })
      return {
        snapshotId: `dg_${screenshot.observationRef}`,
        capturedAt: screenshot.capturedAt,
        screenshot,
        windows: [],
        targetCandidates: [],
        staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
      }
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })
    const readinessIssues = async () => (getRuntimePreflight({
      config,
      displayInfo: await runtime.executor.getDisplayInfo(),
      executionTarget: await runtime.executor.getExecutionTarget(),
      lastScreenshot: runtime.session.getLastScreenshot(),
    })).mutationReadinessIssues

    const initialObservation = await invoke('computer_observe')
    expect(initialObservation.content).toContainEqual(expect.objectContaining({ type: 'image' }))
    expect(await readinessIssues()).toEqual([])
    const previous = runtime.session.getLastScreenshot()
    await expect(client.click({
      x: 180,
      y: 150,
      pointerTrace: [{ x: 180, y: 150, delayMs: 0 }],
    })).rejects.toThrow()
    const taintedIssues = await readinessIssues()
    expect(taintedIssues).toEqual([expect.stringContaining('remote runner session is tainted')])

    const verification = await invoke('computer_verify', { check: 'screenshot_ready' })

    expect(verification.structuredContent?.status).toBe('window_state_not_matched')
    expect(verification.content).toEqual([expect.objectContaining({ type: 'text' })])
    expect(await readinessIssues()).toEqual(taintedIssues)
    expect(runtime.session.getLastScreenshot()).toEqual(previous)

    const observation = await invoke('computer_observe')
    expect(observation.content).toContainEqual(expect.objectContaining({ type: 'image' }))
    expect(runtime.session.getLastScreenshot()?.path).not.toBe(previous?.path)
    expect(await readinessIssues()).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  //
  // The header and final chunk can be present when the image data is missing.
  //
  // The result reports those markers and leaves image decoding unverified.
  it('reports the PNG markers of a capture without making a claim about image decoding', async () => {
    const { runtime, executeAction } = createRuntime()
    const screenshot = samplePngScreenshot()
    const png = Buffer.from(screenshot.dataBase64, 'base64')
    const withoutImageData = Buffer.concat([png.subarray(0, 33), png.subarray(-12)])
    runtime.executor.takeScreenshot = vi.fn().mockResolvedValue({
      ...screenshot,
      dataBase64: withoutImageData.toString('base64'),
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_verify', { check: 'screenshot_ready' })

    expect(result.structuredContent).toMatchObject({
      status: 'window_state_matched',
      observed: { width: 2, height: 2 },
      businessVerification: {
        status: 'unknown',
        proves: 'The screenshot request returned the expected PNG header and final chunk.',
        doesNotProve: expect.stringContaining('Frame freshness, image decoding, and the effect of an earlier action remain unverified.'),
      },
    })
    expect(result.structuredContent?.observed).not.toHaveProperty('available')
    expect(result.content[0]).toEqual(expect.objectContaining({
      text: expect.stringContaining('Frame freshness, image decoding, and the effect of an earlier action remain unverified.'),
    }))
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // ROOT CAUSE:
  // A truncated PNG can still contain dimensions. The screenshot check also needs the final PNG chunk.
  it('omits evidence references for captures that fail the PNG check', async () => {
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
        ...samplePngScreenshot(),
        dataBase64: Buffer.from(samplePngScreenshot().dataBase64, 'base64').subarray(0, -12).toString('base64'),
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
      dataBase64: samplePngScreenshot().dataBase64,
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

  // https://github.com/moeru-ai/airi/pull/3658#discussion_r4766126354
  it('discards a completed Wayland observation when the caller cancels before publication', async () => {
    const caller = new AbortController()
    const { runtime, executeAction } = createRuntime(createTestConfig({ executor: 'auv-wayland' }))
    vi.spyOn(runtime.executor, 'takeScreenshot').mockResolvedValue(samplePngScreenshot())
    const { captureDesktopGrounding } = await vi.importActual<typeof import('../desktop-grounding')>('../desktop-grounding')
    captureDesktopGroundingMock.mockImplementationOnce(async (params) => {
      const snapshot = await captureDesktopGrounding(params)
      caller.abort(new Error('Observation cancelled'))
      return snapshot
    })
    const { server, invoke } = createMockServer()
    registerDesktopGroundingTools({ server, runtime, executeAction })

    const result = await invoke('computer_observe', { includeChrome: false }, caller.signal)
    expect(result.isError).toBe(true)
    expect(result.content).toContainEqual({ type: 'text', text: 'computer_observe failed: Observation cancelled' })
    expect(runtime.stateManager.getState().lastGroundingSnapshot).toBeUndefined()
    expect(runtime.session.getLastScreenshot()).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3577
  // A Wayland verification previously read the last screenshot even after a capture failed.
  it('requests a Wayland screenshot and reports capture failure after an earlier success', async () => {
    const { captureDesktopGrounding } = await vi.importActual<typeof import('../desktop-grounding')>('../desktop-grounding')
    captureDesktopGroundingMock.mockImplementation(captureDesktopGrounding)
    const config = createTestConfig({ executor: 'auv-wayland', timeoutMs: 3500 })
    const { runtime, executeAction } = createRuntime()
    const screenshot = { ...samplePngScreenshot(), sourceDisplayId: 'fixture-display' }
    const takeScreenshot = vi.fn().mockResolvedValue(screenshot)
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
    const timeout = vi.spyOn(AbortSignal, 'timeout')

    try {
      registerDesktopGroundingTools({ server, runtime: { ...runtime, config, executor, session: new ComputerUseSession(config) }, executeAction })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const { tools } = await client.listTools()
      expect(tools.map(tool => tool.name).sort()).toEqual(['computer_observe', 'computer_verify'])
      expect(tools.find(tool => tool.name === 'computer_observe')?.inputSchema.properties).toHaveProperty('includeChrome')

      const verify = { name: 'computer_verify', arguments: { check: 'screenshot_ready' } }
      const beforeObservation = CallToolResultSchema.parse(await client.callTool(verify))
      expect(beforeObservation.structuredContent).toMatchObject({
        status: 'window_state_matched',
        businessVerification: { status: 'unknown' },
        observed: { width: 2, height: 2 },
      })
      expect(beforeObservation.content).toHaveLength(1)
      expect(takeScreenshot).toHaveBeenCalledExactlyOnceWith(
        { label: 'computer_verify', preserveRunnerTaint: true },
        { signal: expect.any(AbortSignal) },
      )
      expect(runtime.stateManager.getState().lastScreenshot).toBeUndefined()
      expect(timeout).toHaveBeenCalledWith(config.timeoutMs)

      timeout.mockClear()
      const observation = CallToolResultSchema.parse(await client.callTool({ name: 'computer_observe', arguments: { includeChrome: false } }))
      expect(timeout).toHaveBeenCalledWith(config.timeoutMs)
      expect(observation.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: screenshot.dataBase64 })
      expect(observation.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Windows: unavailable') })
      expect(observation.content[0]).not.toMatchObject({ text: expect.stringContaining('AX tree') })
      expect(observation.structuredContent).toBeUndefined()
      expect(ensureBridge).not.toHaveBeenCalled()

      takeScreenshot.mockRejectedValueOnce(new Error('Portal rejected capture'))
      const failedObservation = CallToolResultSchema.parse(await client.callTool({ name: 'computer_observe', arguments: {} }))
      expect(failedObservation.isError).not.toBe(true)
      expect(failedObservation.content).toEqual([{ type: 'text', text: expect.stringContaining('Stale: screenshot') }])
      expect(failedObservation.content[0]).toMatchObject({ text: expect.stringContaining('Chrome page: Fixture page (https://example.com/)') })
      expect(failedObservation.content[0]).toMatchObject({ text: expect.stringContaining('No interactable targets found.') })
      expect(failedObservation.content[0]).not.toMatchObject({ text: expect.stringContaining('  Hint:') })
      expect(failedObservation.structuredContent).toBeUndefined()
      expect(ensureBridge).toHaveBeenCalledExactlyOnceWith(cdpUrl)
      expect(collect).toHaveBeenCalledOnce()
      takeScreenshot.mockRejectedValueOnce(new Error('Portal rejected capture'))
      const afterFailure = CallToolResultSchema.parse(await client.callTool(verify))
      expect(afterFailure.isError).toBe(true)
      expect(afterFailure.structuredContent).toMatchObject({
        status: 'error',
        error: 'Portal rejected capture',
        businessVerification: { status: 'unknown' },
      })
      expect(takeScreenshot).toHaveBeenCalledTimes(4)
      expect(executor.observeWindows).not.toHaveBeenCalled()
      expect(executor.getForegroundContext).not.toHaveBeenCalled()
      expect(executor.getExecutionTarget).not.toHaveBeenCalled()
    }
    finally {
      timeout.mockRestore()
      await client.close()
      await server.close()
    }
  })
})

function executionIdFrom(result: CallToolResult) {
  const structured = result.structuredContent
  if (!structured || typeof structured !== 'object' || !('execution' in structured))
    return undefined
  const execution = structured.execution
  if (!execution || typeof execution !== 'object' || !('executionId' in execution))
    return undefined
  return typeof execution.executionId === 'string' ? execution.executionId : undefined
}
