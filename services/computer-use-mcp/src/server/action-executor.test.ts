import type { CdpBridge } from '../browser-dom/cdp-bridge'
import type { ComputerUseConfig, ExecutorKind } from '../types'
import type { ComputerUseServerRuntime } from './runtime'

import { describe, expect, it, vi } from 'vitest'

import { BrowserDomExtensionBridge } from '../browser-dom/extension-bridge'
import { chromeElementsToTargetCandidates } from '../chrome-semantic-adapter'
import { ComputerUseSession } from '../session'
import { RunStateManager } from '../state'
import {
  createDisplayInfo,
  createLastScreenshot,
  createLocalExecutionTarget,
  createRemoteExecutionTarget,
  createTerminalState,
  createTestConfig,
  samplePngScreenshot,
} from '../test-fixtures'
import { createExecuteAction } from './action-executor'
import { resolvePendingAction } from './register-tools'

import * as desktopGrounding from '../desktop-grounding'

function createRuntimeForActionTest(configOverrides: Partial<ComputerUseConfig> = {}) {
  const stateManager = new RunStateManager()
  const session = {
    listPendingActions: vi.fn().mockReturnValue([]),
    record: vi.fn().mockResolvedValue(undefined),
    createPendingAction: vi.fn(),
    getLastScreenshot: vi.fn().mockReturnValue(undefined),
    setLastScreenshot: vi.fn(),
    getTerminalState: vi.fn().mockReturnValue(createTerminalState()),
    setTerminalState: vi.fn(),
    getPointerPosition: vi.fn().mockReturnValue(undefined),
    setPointerPosition: vi.fn(),
  }
  const executor = {
    kind: 'dry-run' as ExecutorKind,
    describe: () => ({ kind: 'dry-run' as ExecutorKind, notes: [] }),
    getExecutionTarget: vi.fn().mockResolvedValue(createLocalExecutionTarget()),
    getForegroundContext: vi.fn().mockResolvedValue({
      available: true,
      appName: 'Google Chrome',
      platform: 'darwin',
    }),
    getDisplayInfo: vi.fn().mockResolvedValue(createDisplayInfo({
      platform: 'darwin',
    })),
    getPermissionInfo: vi.fn(),
    observeWindows: vi.fn(),
    takeScreenshot: vi.fn(),
    openApp: vi.fn(),
    focusApp: vi.fn(),
    click: vi.fn().mockResolvedValue({
      performed: true,
      backend: 'dry-run' as const,
      notes: [],
    }),
    typeText: vi.fn(),
    pressKeys: vi.fn(),
    scroll: vi.fn(),
    wait: vi.fn(),
  }
  const desktopSessionController = {
    getSession: vi.fn().mockReturnValue(null),
    ensureControlledAppInForeground: vi.fn(),
    touch: vi.fn(),
  }
  const terminalRunner = {
    describe: () => ({ kind: 'local-shell-runner' as const, notes: [] }),
    execute: vi.fn(),
    getState: vi.fn().mockReturnValue(createTerminalState()),
    resetState: vi.fn(),
  }
  const browserDomBridge = {
    getStatus: vi.fn().mockReturnValue({
      enabled: true,
      host: '127.0.0.1',
      port: 8765,
      connected: true,
      pendingRequests: 0,
    }),
    getActiveTab: vi.fn().mockImplementation(async (tabId?: number) => ({
      id: tabId ?? 42,
      url: 'https://example.com/account',
      title: 'Example Account',
    })),
    supportsAction: vi.fn().mockReturnValue(true),
    clickSelector: vi.fn().mockResolvedValue(undefined),
    setInputValue: vi.fn().mockResolvedValue([]),
    checkCheckbox: vi.fn().mockResolvedValue(undefined),
    selectOption: vi.fn().mockResolvedValue([]),
    triggerEvent: vi.fn().mockResolvedValue([]),
  }
  const cdpBridgeManager = {
    ensureBridge: vi.fn().mockResolvedValue({}),
    getStatus: vi.fn().mockReturnValue({
      cdpUrl: 'http://localhost:9222',
      connected: false,
    }),
    probeAvailability: vi.fn().mockResolvedValue({
      endpoint: 'http://localhost:9222',
      connected: false,
      connectable: true,
    }),
  }

  const runtime = {
    config: createTestConfig({
      executor: 'dry-run',
      approvalMode: 'never',
      defaultCaptureAfter: false,
      denyWindowTitles: [],
      ...configOverrides,
    }),
    session,
    executor,
    terminalRunner,
    browserDomBridge,
    cdpBridgeManager,
    stateManager,
    taskMemory: {},
    desktopSessionController,
    chromeSessionManager: {
      getSessionInfo: vi.fn().mockReturnValue(undefined),
    },
  } as unknown as ComputerUseServerRuntime

  return {
    runtime,
    session,
    executor,
    cdpBridgeManager,
    stateManager,
    desktopSessionController,
  }
}

function createMultiDisplayInfo() {
  return createDisplayInfo({
    platform: 'darwin',
    logicalWidth: 1512,
    logicalHeight: 982,
    pixelWidth: 3024,
    pixelHeight: 1964,
    scaleFactor: 2,
    isRetina: true,
    displayCount: 2,
    displays: [
      {
        displayId: 1,
        isMain: true,
        isBuiltIn: true,
        bounds: { x: 0, y: 0, width: 1512, height: 982 },
        visibleBounds: { x: 0, y: 65, width: 1512, height: 884 },
        scaleFactor: 2,
        pixelWidth: 3024,
        pixelHeight: 1964,
      },
      {
        displayId: 3,
        isMain: false,
        isBuiltIn: false,
        bounds: { x: -222, y: -1080, width: 1920, height: 1080 },
        visibleBounds: { x: -222, y: -1080, width: 1920, height: 1080 },
        scaleFactor: 1,
        pixelWidth: 1920,
        pixelHeight: 1080,
      },
    ],
    combinedBounds: { x: -222, y: -1080, width: 1920, height: 2062 },
    capturedAt: '2026-04-27T00:00:00.000Z',
  })
}

function createCombinedDisplayBoundsConfig() {
  return {
    allowedBounds: { x: -222, y: -1080, width: 1920, height: 2062 },
  }
}

function groundedExtensionSnapshot(snapshotId: string) {
  return {
    snapshotId,
    capturedAt: new Date().toISOString(),
    foregroundApp: 'Google Chrome',
    windows: [],
    chromeSemanticSnapshot: { source: 'extension', tabId: 42, pageUrl: 'https://example.com/account' },
    screenshot: {
      dataBase64: '',
      mimeType: 'image/png',
      path: '',
      capturedAt: new Date().toISOString(),
    },
    targetCandidates: [
      {
        id: 't_0',
        source: 'chrome_dom',
        appName: 'Google Chrome',
        role: 'button',
        label: 'Submit',
        bounds: { x: 100, y: 200, width: 80, height: 30 },
        confidence: 0.95,
        interactable: true,
        selector: '#submit',
        frameId: 0,
        isPageContent: true,
      },
    ],
    staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
  }
}

function auvBrowserDisplayInfo() {
  return createDisplayInfo({
    platform: 'darwin',
    displays: [{
      displayId: 1,
      isMain: true,
      isBuiltIn: false,
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      visibleBounds: { x: 0, y: 0, width: 1280, height: 720 },
      scaleFactor: 1,
      pixelWidth: 1280,
      pixelHeight: 720,
    }],
  })
}

describe('createExecuteAction', () => {
  it.each([
    { tool: 'desktop_screenshot', action: { kind: 'screenshot', input: { label: 'preview' } }, placeholder: true },
    { tool: 'desktop_wait', action: { kind: 'wait', input: { durationMs: 0, captureAfter: true } }, placeholder: undefined },
  ] as const)('keeps separate metadata snapshots for $tool', async ({ tool, action, placeholder }) => {
    const { runtime, executor, session } = createRuntimeForActionTest()
    runtime.session = new ComputerUseSession(runtime.config)
    vi.spyOn(runtime.session, 'record').mockImplementation(session.record)
    const info = createLastScreenshot({ note: 'Preview', sourceWindowId: 'window-1', placeholder: placeholder ?? false })
    executor.takeScreenshot.mockResolvedValue({ ...samplePngScreenshot(), ...info, placeholder, publicUrl: 'https://example.com/frame', observationRef: 'frame' })
    executor.wait.mockResolvedValue({ performed: true, backend: 'dry-run', notes: [] })

    const result = await createExecuteAction(runtime)(action, tool)
    expect(result.isError).not.toBe(true)
    expect(executor.takeScreenshot).toHaveBeenCalledOnce()
    expect(runtime.session.getLastScreenshot()).toStrictEqual(info)
    expect(runtime.stateManager.getState().lastScreenshot).toStrictEqual(info)
    expect(runtime.stateManager.getState().lastScreenshot).not.toBe(runtime.session.getLastScreenshot())
  })

  it('skips default capture after an opt-out or a window observation', async () => {
    const { runtime, executor } = createRuntimeForActionTest({ defaultCaptureAfter: true })
    executor.wait.mockResolvedValue({ performed: true, backend: 'dry-run', notes: [] })
    executor.observeWindows.mockResolvedValue({ windows: [], observedAt: '2026-01-02T00:00:00.000Z' })
    const execute = createExecuteAction(runtime)

    const wait = await execute({ kind: 'wait', input: { durationMs: 0, captureAfter: false } }, 'desktop_wait')
    const windows = await execute({ kind: 'observe_windows', input: {} }, 'desktop_observe_windows')

    expect(wait.structuredContent?.status).toBe('executed')
    expect(windows.structuredContent?.status).toBe('executed')
    expect(executor.takeScreenshot).not.toHaveBeenCalled()
  })

  it('denies direct Wayland desktop mutation before probing the target', async () => {
    const { runtime, executor } = createRuntimeForActionTest({ executor: 'auv-wayland', approvalMode: 'actions' })
    const executeAction = createExecuteAction(runtime)

    const denied = await executeAction({ kind: 'click', input: { x: 1, y: 1 } }, 'desktop_click', { skipApprovalQueue: true })

    expect(denied.structuredContent).toMatchObject({ status: 'denied' })
    expect(executor.getExecutionTarget).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('runs two waits together', async () => {
    const { runtime, executor } = createRuntimeForActionTest()
    let entered = 0
    let release = () => {}
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const bothEntered = new Promise<void>((resolve) => {
      executor.wait.mockImplementation(async () => {
        entered += 1
        if (entered === 2)
          resolve()
        await hold
        return { performed: true, backend: 'dry-run', notes: [] }
      })
    })

    const executeAction = createExecuteAction(runtime)
    const first = executeAction({ kind: 'wait', input: { durationMs: 0 } }, 'computer_act')
    const second = executeAction({ kind: 'wait', input: { durationMs: 0 } }, 'computer_act')
    await bothEntered

    expect(entered).toBe(2)
    release()
    const results = await Promise.all([first, second])
    expect(results[0]?.isError).not.toBe(true)
    expect(results[1]?.isError).not.toBe(true)
  })

  it('executes desktop_click_target through the shared policy and audit pipeline', async () => {
    const { runtime, executor, session, stateManager } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).not.toBe(true)
    expect(executor.click).toHaveBeenCalledWith(expect.objectContaining({
      x: 140,
      y: 215,
      button: 'left',
      clickCount: 1,
      pointerTrace: [{ x: 140, y: 215, delayMs: 0 }],
    }), expect.objectContaining({ signal: undefined }))
    expect(session.setPointerPosition).toHaveBeenCalledWith({ x: 140, y: 215 })
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({
      event: 'executed',
      toolName: 'desktop_click_target',
      action: { kind: 'desktop_click_target', input: { candidateId: 't_0' } },
    }))
    expect(stateManager.getState().lastClickedCandidateId).toBe('t_0')
    expect(stateManager.getState().lastPointerIntent).toMatchObject({
      candidateId: 't_0',
      phase: 'completed',
      executionResult: 'success',
    })
    expect(result.content.find(item => item.type === 'text')?.text).toContain('Clicked: ax AXButton "Submit"')
  })

  it('queues desktop_click_target without refocusing when approval is required', async () => {
    const { runtime, executor, session, desktopSessionController, stateManager } = createRuntimeForActionTest({ approvalMode: 'all' })
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_queue',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    let capturedPending: Record<string, unknown> | undefined
    session.createPendingAction.mockImplementation((record: Record<string, unknown>) => {
      capturedPending = {
        id: 'pa_1',
        createdAt: new Date().toISOString(),
        ...record,
      }
      return capturedPending
    })
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'AIRI',
      platform: 'darwin',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.structuredContent).toMatchObject({
      status: 'approval_required',
      pendingActionId: 'pa_1',
      action: {
        kind: 'desktop_click_target',
        input: { candidateId: 't_0' },
      },
    })
    expect(session.createPendingAction).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'desktop_click_target',
      action: { kind: 'desktop_click_target', input: { candidateId: 't_0' } },
      context: expect.objectContaining({ appName: 'Google Chrome' }),
    }))
    expect(capturedPending?.preparedGrounding).toEqual({
      snapshotId: 'dg_queue',
      candidateId: 't_0',
      candidateLabel: 'Submit',
    })
    expect(desktopSessionController.ensureControlledAppInForeground).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('refuses approved desktop_click_target when bound grounding no longer matches', async () => {
    const { runtime, executor, stateManager } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_stale',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Save',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target', {
      skipApprovalQueue: true,
      boundGrounding: {
        snapshotId: 'dg_original',
        candidateId: 't_0',
        candidateLabel: 'Save',
      },
    })

    expect(result.isError).toBe(true)
    expect(result.content.find(item => item.type === 'text')?.text).toContain('Grounding snapshot changed during approval')
    expect(result.structuredContent).toMatchObject({
      status: 'failed',
      noNewDispatch: true,
      execution: { status: 'failed', dispatch: 'not_started', doNotReplay: false },
    })
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('clicks a bound target after refreshing a stale snapshot that still matches', async () => {
    const { runtime, executor, stateManager, cdpBridgeManager } = createRuntimeForActionTest()
    const bounds = { x: 100, y: 200, width: 80, height: 30 }
    const cdpBridge = { getStatus: vi.fn().mockReturnValue({ connected: true }) } as unknown as CdpBridge
    cdpBridgeManager.getStatus.mockReturnValue({ cdpUrl: 'http://localhost:9222', connected: true })
    cdpBridgeManager.ensureBridge.mockResolvedValue(cdpBridge)
    vi.spyOn(desktopGrounding, 'captureDesktopGrounding').mockResolvedValue({
      snapshotId: 'dg_fresh',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_fresh',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Save',
          bounds,
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_aged',
      capturedAt: new Date(Date.now() - 30_000).toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Save',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target', {
      skipApprovalQueue: true,
      boundGrounding: {
        snapshotId: 'dg_aged',
        candidateId: 't_0',
        candidateLabel: 'Save',
      },
    })

    expect(result.isError).not.toBe(true)
    expect(executor.click).toHaveBeenCalledOnce()
    expect(desktopGrounding.captureDesktopGrounding).toHaveBeenCalledOnce()
    expect(cdpBridgeManager.ensureBridge).toHaveBeenCalledWith('http://localhost:9222')
    expect(desktopGrounding.captureDesktopGrounding).toHaveBeenCalledWith(expect.objectContaining({ cdpBridge }))
  })

  it('refuses a stale bound click when the refreshed target moved', async () => {
    const { runtime, executor, stateManager } = createRuntimeForActionTest()
    vi.spyOn(desktopGrounding, 'captureDesktopGrounding').mockResolvedValue({
      snapshotId: 'dg_moved',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_moved',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Save',
          bounds: { x: 800, y: 800, width: 20, height: 20 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_aged',
      capturedAt: new Date(Date.now() - 30_000).toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Save',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target', {
      skipApprovalQueue: true,
      boundGrounding: {
        snapshotId: 'dg_aged',
        candidateId: 't_0',
        candidateLabel: 'Save',
      },
    })

    expect(result.isError).toBe(true)
    expect(result.content.find(item => item.type === 'text')?.text).toContain('moved during approval')
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('refuses typed input when the approved foreground window changed', async () => {
    const { runtime, executor } = createRuntimeForActionTest()
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'Terminal',
      windowTitle: 'Terminal',
      platform: 'darwin',
    })
    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'type_text', input: { text: 'hello' } }, 'type_text', {
      skipApprovalQueue: true,
      approvedContext: {
        available: true,
        appName: 'Notes',
        windowTitle: 'Notes',
        platform: 'darwin',
      },
    })

    expect(result.isError).toBe(true)
    expect(result.content.find(item => item.type === 'text')?.text).toContain('foreground')
    expect(executor.typeText).not.toHaveBeenCalled()
  })

  it('rejects an approved desktop click that has no prepared grounding', async () => {
    const { runtime, executor, session, stateManager } = createRuntimeForActionTest()
    const pending = {
      id: 'pa_missing',
      createdAt: new Date().toISOString(),
      toolName: 'desktop_click_target',
      action: { kind: 'desktop_click_target' as const, input: { candidateId: 't_0' } },
      context: { available: true, appName: 'Notes', platform: 'darwin' as const },
      policy: {
        allowed: true,
        requiresApproval: true,
        reasons: [],
        riskLevel: 'medium' as const,
      },
    }
    const pendingActions = new Map<string, typeof pending>([[pending.id, pending]])
    Object.assign(session, {
      getPendingAction: (id: string) => pendingActions.get(id),
      removePendingAction: (id: string) => pendingActions.delete(id),
      listPendingActions: () => [...pendingActions.values()],
    })
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_live',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Notes',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Notes',
          role: 'AXButton',
          label: 'Save',
          bounds: { x: 10, y: 10, width: 20, height: 20 },
          confidence: 0.9,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)

    const result = await resolvePendingAction({
      runtime,
      executeAction: createExecuteAction(runtime),
      id: pending.id,
      decision: { type: 'approve', source: 'host-approval' },
    })

    expect(result.structuredContent).toMatchObject({
      status: 'cancelled',
      reason: 'Desktop click approval is missing prepared grounding.',
    })
    expect(executor.click).not.toHaveBeenCalled()
    expect(pendingActions.has(pending.id)).toBe(false)
  })

  it('uses controlled-app context for desktop_click_target policy and refocuses only during execution', async () => {
    const { runtime, executor, session, stateManager, desktopSessionController } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    desktopSessionController.ensureControlledAppInForeground.mockResolvedValue(true)
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'AIRI',
      platform: 'darwin',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).not.toBe(true)
    expect(desktopSessionController.ensureControlledAppInForeground).toHaveBeenCalledWith(expect.objectContaining({
      currentForeground: expect.objectContaining({ appName: 'AIRI' }),
    }))
    expect(executor.click).toHaveBeenCalledOnce()
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({
      event: 'executed',
      context: expect.objectContaining({ appName: 'Google Chrome' }),
      policy: expect.objectContaining({ allowed: true }),
    }))
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({
      event: 'requested',
      result: expect.objectContaining({
        actualForegroundContext: expect.objectContaining({ appName: 'AIRI' }),
      }),
    }))
  })

  it('does not refocus when desktop_click_target stays on browser_dom', async () => {
    const { runtime, executor, stateManager, desktopSessionController } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'chrome_dom',
          appName: 'Google Chrome',
          role: 'button',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
          selector: '#submit',
          frameId: 0,
          isPageContent: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'AIRI',
      platform: 'darwin',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).not.toBe(true)
    expect(desktopSessionController.ensureControlledAppInForeground).not.toHaveBeenCalled()
    expect(executor.focusApp).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()
    expect(result.structuredContent).toMatchObject({
      status: 'executed',
      backendResult: expect.objectContaining({
        executionMode: 'browser_surface',
      }),
    })
    expect(runtime.browserDomBridge.clickSelector).toHaveBeenCalledWith(expect.objectContaining({ tabId: 42 }))
  })

  it('keeps the native window identity for AUV preflight on a grounded browser click (PR #3850)', async () => {
    const { runtime, executor, stateManager } = createRuntimeForActionTest({
      executor: 'auv',
      approvalMode: 'never',
      requireSessionTagForMutatingActions: false,
      requireAllowedBoundsForMutatingActions: false,
      requireCoordinateAlignmentForMutatingActions: false,
    })
    stateManager.updateGroundingSnapshot(groundedExtensionSnapshot('dg_auv_browser') as any)
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'Google Chrome',
      windowTitle: 'Example Account',
      windowId: 'window-chrome',
      platform: 'darwin',
    })
    executor.getDisplayInfo.mockResolvedValue(auvBrowserDisplayInfo())
    vi.mocked(runtime.session.getLastScreenshot).mockReturnValue(createLastScreenshot({
      capturedAt: new Date().toISOString(),
      executionTargetMode: 'local-windowed',
      sourceHostName: 'macbook-pro',
      sourceDisplayId: undefined,
      sourceWindowId: 'window-chrome',
      sourceSessionTag: runtime.config.sessionTag,
    }))

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toMatchObject({ status: 'executed' })
    expect(runtime.browserDomBridge.clickSelector).toHaveBeenCalledWith(expect.objectContaining({ tabId: 42 }))
  })

  it('keeps the native foreground title in the approval context of a grounded browser click (PR #3850)', async () => {
    const { runtime, executor, session, stateManager } = createRuntimeForActionTest({
      executor: 'auv',
      approvalMode: 'actions',
      requireSessionTagForMutatingActions: false,
      requireAllowedBoundsForMutatingActions: false,
      requireCoordinateAlignmentForMutatingActions: false,
    })
    const pendingInputs: Array<Record<string, unknown>> = []
    session.createPendingAction.mockImplementation((input: Record<string, unknown>) => {
      pendingInputs.push(input)
      return { id: 'pending-browser', createdAt: new Date().toISOString(), ...input }
    })
    stateManager.updateGroundingSnapshot(groundedExtensionSnapshot('dg_auv_approval') as any)
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'Google Chrome',
      windowTitle: 'Example Account - Google Chrome',
      windowId: 'window-chrome',
      platform: 'darwin',
    })
    executor.getDisplayInfo.mockResolvedValue(auvBrowserDisplayInfo())
    vi.mocked(runtime.session.getLastScreenshot).mockReturnValue(createLastScreenshot({
      capturedAt: new Date().toISOString(),
      executionTargetMode: 'local-windowed',
      sourceHostName: 'macbook-pro',
      sourceDisplayId: undefined,
      sourceWindowId: 'window-chrome',
      sourceSessionTag: runtime.config.sessionTag,
    }))

    const result = await createExecuteAction(runtime)({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.structuredContent).toMatchObject({ status: 'approval_required' })
    expect(pendingInputs[0]?.context).toMatchObject({
      appName: 'Google Chrome',
      windowTitle: 'Example Account - Google Chrome',
      windowId: 'window-chrome',
    })
  })

  // https://github.com/moeru-ai/airi/pull/3850#discussion_r4957711667
  // ROOT CAUSE:
  // A CDP observation and an extension observation both produce chrome_dom targets.
  // Without an extension, the tab lookup blocked the native route before it checked the foreground title.
  // Keep the foreground check for CDP-only clicks and reserve tab binding for the extension.
  it.each([
    { windowTitle: 'Example', allowed: true },
    { windowTitle: 'Archive', allowed: false },
    { windowTitle: undefined, allowed: false },
  ])('checks the foreground title "$windowTitle" for a CDP-only target (PR #3850)', async ({ windowTitle, allowed }) => {
    const { runtime, executor, stateManager, cdpBridgeManager } = createRuntimeForActionTest({
      denyWindowTitles: ['Archive'],
    })
    runtime.browserDomBridge = new BrowserDomExtensionBridge(runtime.config.browserDomBridge)
    const capturedAt = new Date().toISOString()
    const pageUrl = 'https://example.com/'
    const pageTitle = 'Example'
    const interactiveElements = [{ tag: 'button', id: 'next', text: 'Next', rect: { x: 20, y: 30, w: 90, h: 24 } }]
    const [candidate] = chromeElementsToTargetCandidates(interactiveElements, { x: 0, y: 0, width: 800, height: 600 })
    cdpBridgeManager.getStatus.mockReturnValue({ connected: true, cdpUrl: 'http://localhost:9222', pageUrl, pageTitle })
    cdpBridgeManager.probeAvailability.mockResolvedValue({ connected: true, connectable: true, endpoint: 'http://localhost:9222' })
    executor.getForegroundContext.mockResolvedValue({ available: true, appName: 'Google Chrome', windowTitle, platform: 'darwin' })
    stateManager.updateGroundingSnapshot({
      snapshotId: 'example',
      capturedAt,
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: { ...samplePngScreenshot(), capturedAt },
      chromeSemanticSnapshot: { source: 'cdp', capturedAt, interactiveElements, pageUrl, pageTitle },
      targetCandidates: [{ ...candidate, id: 'next' }],
      staleFlags: { screenshot: false, ax: true, chromeSemantic: false },
    })

    const result = await createExecuteAction(runtime)(
      { kind: 'desktop_click_target', input: { candidateId: 'next' } },
      'desktop_click_target',
    )

    if (allowed) {
      expect(result.structuredContent).toMatchObject({ status: 'executed', backendResult: { executionRoute: 'os_input' } })
      expect(executor.click).toHaveBeenCalledOnce()
    }
    else {
      expect(result.isError).toBe(true)
      expect(executor.click).not.toHaveBeenCalled()
    }
  })

  it('applies denyWindowTitles to a grounded browser target before desktop routing', async () => {
    const { runtime, stateManager } = createRuntimeForActionTest({
      approvalMode: 'never',
      denyWindowTitles: ['account settings'],
    })
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'AIRI',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      chromeSemanticSnapshot: {
        tabId: 42,
        pageUrl: 'https://example.com/account',
        pageTitle: 'Example Account',
        interactiveElements: [],
        capturedAt: new Date().toISOString(),
        source: 'extension',
      },
      targetCandidates: [{
        id: 't_0',
        source: 'chrome_dom',
        appName: 'Google Chrome',
        role: 'button',
        label: 'Submit',
        bounds: { x: 100, y: 200, width: 80, height: 30 },
        confidence: 0.95,
        interactable: true,
        selector: '#submit',
        frameId: 0,
        isPageContent: true,
      }],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    runtime.browserDomBridge.getActiveTab = vi.fn().mockResolvedValue({
      id: 42,
      url: 'https://example.com/account',
      title: 'Example Account Settings',
    })

    const result = await createExecuteAction(runtime)(
      { kind: 'desktop_click_target', input: { candidateId: 't_0' } },
      'desktop_click_target',
    )

    expect(result.structuredContent).toMatchObject({ status: 'denied' })
    expect((result.structuredContent as Record<string, any>).policy.reasons).toContain('foreground window denied: Example Account Settings')
    expect(runtime.browserDomBridge.clickSelector).not.toHaveBeenCalled()
  })

  it('rechecks denyWindowTitles after focusing before OS fallback for a browser target', async () => {
    const { runtime, executor, stateManager, desktopSessionController } = createRuntimeForActionTest({
      approvalMode: 'never',
      denyWindowTitles: ['account settings'],
    })
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'AIRI',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      chromeSemanticSnapshot: {
        tabId: 42,
        pageUrl: 'https://example.com/account',
        pageTitle: 'Example Account',
        interactiveElements: [],
        capturedAt: new Date().toISOString(),
        source: 'extension',
      },
      targetCandidates: [{
        id: 't_0',
        source: 'chrome_dom',
        appName: 'Google Chrome',
        role: 'button',
        label: 'Submit',
        bounds: { x: 100, y: 200, width: 80, height: 30 },
        confidence: 0.95,
        interactable: true,
        selector: '#submit',
        frameId: 0,
        isPageContent: true,
      }],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    runtime.browserDomBridge.getActiveTab = vi.fn().mockResolvedValue({
      id: 42,
      url: 'https://example.com/account',
      title: 'Example Account',
    })
    runtime.browserDomBridge.supportsAction = vi.fn().mockReturnValue(false)
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    desktopSessionController.ensureControlledAppInForeground.mockImplementation(async ({ activateApp }: any) => {
      await activateApp('Google Chrome')
      return false
    })
    executor.getForegroundContext
      .mockResolvedValueOnce({ available: true, appName: 'AIRI', windowTitle: 'AIRI', platform: 'darwin' })
      .mockResolvedValueOnce({ available: true, appName: 'AIRI', windowTitle: 'AIRI', platform: 'darwin' })
      .mockResolvedValueOnce({ available: true, appName: 'Google Chrome', windowTitle: 'Account Settings', platform: 'darwin' })

    const result = await createExecuteAction(runtime)(
      { kind: 'desktop_click_target', input: { candidateId: 't_0' } },
      'desktop_click_target',
    )

    expect(result.isError).toBe(true)
    expect(result.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining('target window is denied by policy') }))
    expect(executor.focusApp).toHaveBeenCalledOnce()
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('refocuses when desktop_click_target falls back to OS input', async () => {
    const { runtime, executor, stateManager, desktopSessionController } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    desktopSessionController.ensureControlledAppInForeground.mockResolvedValue(true)
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'AIRI',
      platform: 'darwin',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).not.toBe(true)
    expect(desktopSessionController.ensureControlledAppInForeground).toHaveBeenCalled()
    expect(executor.click).toHaveBeenCalledOnce()
  })

  it('focuses the candidate app before OS fallback when no controlled session exists', async () => {
    const { runtime, executor, stateManager, desktopSessionController } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'chrome_dom',
          appName: 'Google Chrome',
          role: 'button',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
          selector: '#submit',
          frameId: 0,
          isPageContent: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    desktopSessionController.getSession.mockReturnValue(null)
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'Finder',
      platform: 'darwin',
    })
    ;(runtime.browserDomBridge.supportsAction as any).mockReturnValue(false)

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).not.toBe(true)
    expect(desktopSessionController.ensureControlledAppInForeground).not.toHaveBeenCalled()
    expect(executor.focusApp).toHaveBeenCalledWith({ app: 'Google Chrome' }, expect.objectContaining({ signal: undefined }))
    expect(executor.click).toHaveBeenCalledOnce()
    expect(result.structuredContent).toMatchObject({
      status: 'executed',
      backendResult: expect.objectContaining({
        executionRoute: 'os_input',
        executionMode: 'foreground',
        routeNote: expect.stringContaining('focused Google Chrome before OS input fallback'),
      }),
    })
  })

  it('rejects cross-app desktop_click_target fallback under a controlled session', async () => {
    const { runtime, executor, stateManager, desktopSessionController } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'AIRI',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'AIRI',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'AIRI',
      platform: 'darwin',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).toBe(true)
    expect(result.content.find(item => item.type === 'text')?.text).toContain('cross-app fallback')
    expect(desktopSessionController.ensureControlledAppInForeground).not.toHaveBeenCalled()
    expect(executor.focusApp).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('returns a structured failure when controlled-app refocus fails during desktop_click_target execution', async () => {
    const { runtime, executor, session, stateManager, desktopSessionController } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    desktopSessionController.getSession.mockReturnValue({
      id: 'ds_1',
      controlledApp: 'Google Chrome',
      ownedWindows: [],
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
    })
    desktopSessionController.ensureControlledAppInForeground.mockRejectedValue(new Error('Chrome session unavailable'))
    executor.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'AIRI',
      platform: 'darwin',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).toBe(true)
    expect(result.content.find(item => item.type === 'text')?.text).toContain('Chrome session unavailable')
    expect(executor.click).not.toHaveBeenCalled()
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({
      event: 'failed',
      toolName: 'desktop_click_target',
      context: expect.objectContaining({ appName: 'Google Chrome' }),
      result: expect.objectContaining({ error: 'Chrome session unavailable' }),
    }))
  })

  it('fails desktop_click_target before dispatch when no observe snapshot exists', async () => {
    const { runtime, executor, session } = createRuntimeForActionTest()

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_missing' } }, 'desktop_click_target')

    expect(result.isError).toBe(true)
    expect(result.content.find(item => item.type === 'text')?.text).toContain('No computer_observe snapshot available')
    expect(result.structuredContent).toMatchObject({
      status: 'failed',
      noNewDispatch: true,
      execution: { status: 'failed', dispatch: 'not_started', doNotReplay: false },
    })
    expect(executor.click).not.toHaveBeenCalled()
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({
      event: 'failed',
      toolName: 'desktop_click_target',
      action: { kind: 'desktop_click_target', input: { candidateId: 't_missing' } },
      result: expect.objectContaining({ noNewDispatch: true }),
    }))
  })

  it('denies desktop_click_target with not_started contract during approval prep when observe snapshot is missing or target is unknown', async () => {
    const { runtime, executor, session, stateManager } = createRuntimeForActionTest({ approvalMode: 'actions' })
    const executeAction = createExecuteAction(runtime)

    const missingSnapshot = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_missing' } }, 'desktop_click_target')
    expect(missingSnapshot.isError).toBe(true)
    expect(missingSnapshot.content.find(item => item.type === 'text')?.text).toContain('No computer_observe snapshot available')
    expect(missingSnapshot.structuredContent).toMatchObject({
      status: 'denied',
      execution: { status: 'not_started', dispatch: 'not_started', doNotReplay: false },
    })
    expect(session.createPendingAction).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()

    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_prep',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)

    const unknownCandidate = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_unknown' } }, 'desktop_click_target')
    expect(unknownCandidate.isError).toBe(true)
    expect(unknownCandidate.content.find(item => item.type === 'text')?.text).toContain('not found in snapshot')
    expect(unknownCandidate.structuredContent).toMatchObject({
      status: 'denied',
      execution: { status: 'not_started', dispatch: 'not_started', doNotReplay: false },
    })
    expect(session.createPendingAction).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('keeps unknown and doNotReplay when desktop_click_target fails after reserving the operation', async () => {
    const { runtime, executor, stateManager } = createRuntimeForActionTest()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_post',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: {
        dataBase64: '',
        mimeType: 'image/png',
        path: '',
        capturedAt: new Date().toISOString(),
      },
      targetCandidates: [
        {
          id: 't_0',
          source: 'ax',
          appName: 'Google Chrome',
          role: 'AXButton',
          label: 'Submit',
          bounds: { x: 100, y: 200, width: 80, height: 30 },
          confidence: 0.95,
          interactable: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    executor.click.mockRejectedValueOnce(new Error('SendInput failed mid-flight'))

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'desktop_click_target', input: { candidateId: 't_0' } }, 'desktop_click_target')

    expect(result.isError).toBe(true)
    expect(executor.click).toHaveBeenCalledOnce()
    expect(result.structuredContent).toMatchObject({
      status: 'failed',
      execution: { status: 'unknown', dispatch: 'unknown', doNotReplay: true },
    })
    expect(result.structuredContent?.noNewDispatch).toBeUndefined()
  })

  it('refreshes browser surface availability for direct actions before evaluating strategy', async () => {
    const { runtime, cdpBridgeManager } = createRuntimeForActionTest()

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'click', input: { x: 10, y: 20, captureAfter: false } }, 'desktop_click')

    const summaryText = result.content.find(item => item.type === 'text')?.text ?? ''
    expect(summaryText).toContain('browser_dom')
    expect(runtime.stateManager.getState().browserSurfaceAvailability).toMatchObject({
      preferredSurface: 'browser_dom',
      selectedToolName: 'browser_dom_read_page',
    })
    expect(cdpBridgeManager.probeAvailability).toHaveBeenCalledTimes(1)

    const structured = result.structuredContent as Record<string, any>
    expect(structured.transparency.advisories).toContainEqual(expect.objectContaining({
      kind: 'use_browser_surface',
      reason: expect.stringContaining('extension DOM stack is preferred'),
    }))
  })

  it('does not reuse stale browser-dom typing route when explicit coordinates are provided', async () => {
    const stateManager = new RunStateManager()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: { dataBase64: '', mimeType: 'image/png', path: '', capturedAt: new Date().toISOString() },
      targetCandidates: [
        {
          id: 't_0',
          source: 'chrome_dom',
          appName: 'Google Chrome',
          role: 'textbox',
          label: 'Email',
          bounds: { x: 100, y: 200, width: 140, height: 28 },
          confidence: 0.98,
          interactable: true,
          tag: 'input',
          inputType: 'text',
          selector: '#email',
          frameId: 0,
          isPageContent: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    stateManager.updatePointerIntent({
      mode: 'execute',
      candidateId: 't_0',
      rawPoint: { x: 120, y: 214 },
      snappedPoint: { x: 120, y: 214 },
      source: 'chrome_dom',
      confidence: 0.98,
      path: [{ x: 120, y: 214, delayMs: 0 }],
      phase: 'completed',
      executionResult: 'success',
    }, 't_0')

    const session = {
      listPendingActions: vi.fn().mockReturnValue([]),
      record: vi.fn().mockResolvedValue(undefined),
      createPendingAction: vi.fn(),
      getLastScreenshot: vi.fn().mockReturnValue(undefined),
      setLastScreenshot: vi.fn(),
      getTerminalState: vi.fn().mockReturnValue(createTerminalState()),
      setTerminalState: vi.fn(),
      getPointerPosition: vi.fn().mockReturnValue({ x: 0, y: 0 }),
      setPointerPosition: vi.fn(),
    }
    const executor = {
      kind: 'dry-run' as ExecutorKind,
      describe: () => ({ kind: 'dry-run' as ExecutorKind, notes: [] }),
      getExecutionTarget: vi.fn().mockResolvedValue(createLocalExecutionTarget()),
      getForegroundContext: vi.fn().mockResolvedValue({
        available: true,
        appName: 'Google Chrome',
        platform: 'darwin',
      }),
      getDisplayInfo: vi.fn().mockResolvedValue(createDisplayInfo({
        platform: 'darwin',
      })),
      getPermissionInfo: vi.fn(),
      observeWindows: vi.fn(),
      takeScreenshot: vi.fn(),
      openApp: vi.fn(),
      focusApp: vi.fn(),
      click: vi.fn().mockResolvedValue({
        performed: true,
        backend: 'dry-run' as const,
        notes: [],
      }),
      typeText: vi.fn().mockResolvedValue({
        performed: true,
        backend: 'dry-run' as const,
        notes: [],
      }),
      pressKeys: vi.fn(),
      scroll: vi.fn(),
      wait: vi.fn(),
    }
    const terminalRunner = {
      describe: () => ({ kind: 'local-shell-runner' as const, notes: [] }),
      execute: vi.fn(),
      getState: vi.fn().mockReturnValue(createTerminalState()),
      resetState: vi.fn(),
    }
    const browserDomBridge = {
      getStatus: vi.fn().mockReturnValue({
        enabled: true,
        host: '127.0.0.1',
        port: 8765,
        connected: true,
        pendingRequests: 0,
      }),
      setInputValue: vi.fn().mockResolvedValue(undefined),
    }
    const cdpBridgeManager = {
      probeAvailability: vi.fn().mockResolvedValue({
        endpoint: 'http://localhost:9222',
        connected: false,
        connectable: true,
      }),
    }

    const runtime = {
      config: createTestConfig({
        executor: 'dry-run',
        approvalMode: 'never',
        defaultCaptureAfter: false,
      }),
      session,
      executor,
      terminalRunner,
      browserDomBridge,
      cdpBridgeManager,
      stateManager,
      taskMemory: {},
    } as unknown as ComputerUseServerRuntime

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({
      kind: 'type_text',
      input: {
        x: 300,
        y: 400,
        text: 'hello',
        captureAfter: false,
      },
    }, 'desktop_type_text')

    expect(result.isError).not.toBe(true)
    expect(executor.click).toHaveBeenCalledOnce()
    expect(executor.typeText).toHaveBeenCalledOnce()
    expect(browserDomBridge.setInputValue).not.toHaveBeenCalled()
  })

  it('falls back to OS typing when the connected extension transport does not support setInputValue', async () => {
    const stateManager = new RunStateManager()
    stateManager.updateGroundingSnapshot({
      snapshotId: 'dg_1',
      capturedAt: new Date().toISOString(),
      foregroundApp: 'Google Chrome',
      windows: [],
      screenshot: { dataBase64: '', mimeType: 'image/png', path: '', capturedAt: new Date().toISOString() },
      targetCandidates: [
        {
          id: 't_0',
          source: 'chrome_dom',
          appName: 'Google Chrome',
          role: 'textbox',
          label: 'Email',
          bounds: { x: 100, y: 200, width: 140, height: 28 },
          confidence: 0.98,
          interactable: true,
          tag: 'input',
          inputType: 'text',
          selector: '#email',
          frameId: 0,
          isPageContent: true,
        },
      ],
      staleFlags: { screenshot: false, ax: false, chromeSemantic: false },
    } as any)
    stateManager.updatePointerIntent({
      mode: 'execute',
      candidateId: 't_0',
      rawPoint: { x: 120, y: 214 },
      snappedPoint: { x: 120, y: 214 },
      source: 'chrome_dom',
      confidence: 0.98,
      path: [{ x: 120, y: 214, delayMs: 0 }],
      phase: 'completed',
      executionResult: 'success',
    }, 't_0')

    const session = {
      listPendingActions: vi.fn().mockReturnValue([]),
      record: vi.fn().mockResolvedValue(undefined),
      createPendingAction: vi.fn(),
      getLastScreenshot: vi.fn().mockReturnValue(undefined),
      setLastScreenshot: vi.fn(),
      getTerminalState: vi.fn().mockReturnValue(createTerminalState()),
      setTerminalState: vi.fn(),
      getPointerPosition: vi.fn().mockReturnValue({ x: 0, y: 0 }),
      setPointerPosition: vi.fn(),
    }
    const executor = {
      kind: 'dry-run' as ExecutorKind,
      describe: () => ({ kind: 'dry-run' as ExecutorKind, notes: [] }),
      getExecutionTarget: vi.fn().mockResolvedValue(createLocalExecutionTarget()),
      getForegroundContext: vi.fn().mockResolvedValue({
        available: true,
        appName: 'Google Chrome',
        platform: 'darwin',
      }),
      getDisplayInfo: vi.fn().mockResolvedValue(createDisplayInfo({
        platform: 'darwin',
      })),
      getPermissionInfo: vi.fn(),
      observeWindows: vi.fn(),
      takeScreenshot: vi.fn(),
      openApp: vi.fn(),
      focusApp: vi.fn(),
      click: vi.fn(),
      typeText: vi.fn().mockResolvedValue({
        performed: true,
        backend: 'dry-run' as const,
        notes: [],
      }),
      pressKeys: vi.fn(),
      scroll: vi.fn(),
      wait: vi.fn(),
    }
    const terminalRunner = {
      describe: () => ({ kind: 'local-shell-runner' as const, notes: [] }),
      execute: vi.fn(),
      getState: vi.fn().mockReturnValue(createTerminalState()),
      resetState: vi.fn(),
    }
    const browserDomBridge = {
      getStatus: vi.fn().mockReturnValue({
        enabled: true,
        host: '127.0.0.1',
        port: 8765,
        connected: true,
        pendingRequests: 0,
      }),
      supportsAction: vi.fn().mockImplementation((action: string) => action !== 'setInputValue'),
      setInputValue: vi.fn().mockResolvedValue(undefined),
    }
    const cdpBridgeManager = {
      probeAvailability: vi.fn().mockResolvedValue({
        endpoint: 'http://localhost:9222',
        connected: false,
        connectable: true,
      }),
    }

    const runtime = {
      config: createTestConfig({
        executor: 'dry-run',
        approvalMode: 'never',
        defaultCaptureAfter: false,
      }),
      session,
      executor,
      terminalRunner,
      browserDomBridge,
      cdpBridgeManager,
      stateManager,
      taskMemory: {},
    } as unknown as ComputerUseServerRuntime

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({
      kind: 'type_text',
      input: {
        text: 'hello',
        captureAfter: false,
      },
    }, 'desktop_type_text')

    expect(result.isError).not.toBe(true)
    expect(executor.typeText).toHaveBeenCalledOnce()
    expect(browserDomBridge.setInputValue).not.toHaveBeenCalled()
  })

  it('records main-display metadata while preserving original global logical click coordinates', async () => {
    const { runtime, executor } = createRuntimeForActionTest(createCombinedDisplayBoundsConfig())
    executor.getDisplayInfo.mockResolvedValue(createMultiDisplayInfo())

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'click', input: { x: 100, y: 50, button: 'left', captureAfter: false } }, 'desktop_click')

    expect(result.isError).not.toBe(true)
    expect(executor.click).toHaveBeenCalledWith(expect.objectContaining({
      x: 100,
      y: 50,
      pointerTrace: expect.arrayContaining([
        expect.objectContaining({ x: 100, y: 50 }),
      ]),
    }), expect.objectContaining({ signal: undefined }))

    const structured = result.structuredContent as Record<string, any>
    expect(structured.backendResult.displayPoint).toMatchObject({
      coordinateSpace: 'global-logical',
      global: { x: 100, y: 50 },
      displayId: 1,
      local: { x: 100, y: 50 },
      backingPixel: { x: 200, y: 100 },
      scaleFactor: 2,
    })
  })

  it('accepts negative-coordinate external display clicks and records display-local metadata', async () => {
    const { runtime, executor } = createRuntimeForActionTest(createCombinedDisplayBoundsConfig())
    executor.getDisplayInfo.mockResolvedValue(createMultiDisplayInfo())

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'click', input: { x: -100, y: -500, captureAfter: false } }, 'desktop_click')

    expect(result.isError).not.toBe(true)
    expect(executor.click).toHaveBeenCalledWith(expect.objectContaining({
      x: -100,
      y: -500,
      pointerTrace: expect.arrayContaining([
        expect.objectContaining({ x: -100, y: -500 }),
      ]),
    }), expect.objectContaining({ signal: undefined }))

    const structured = result.structuredContent as Record<string, any>
    expect(structured.backendResult.displayPoint).toMatchObject({
      coordinateSpace: 'global-logical',
      global: { x: -100, y: -500 },
      displayId: 3,
      local: { x: 122, y: 580 },
      backingPixel: { x: 122, y: 580 },
      scaleFactor: 1,
    })
  })

  it('rejects physical-pixel-looking Retina coordinates outside the global logical display contract', async () => {
    const { runtime, executor } = createRuntimeForActionTest({
      allowedBounds: { x: -10_000, y: -10_000, width: 20_000, height: 20_000 },
    })
    executor.getDisplayInfo.mockResolvedValue(createMultiDisplayInfo())

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'click', input: { x: 2000, y: 500, captureAfter: false } }, 'desktop_click')

    expect(result.isError).toBe(true)
    expect(executor.click).not.toHaveBeenCalled()
    expect((result.content[0] as { text: string }).text).toContain('outside connected display bounds')
  })

  it('uses the same display resolver for type_text preparatory clicks', async () => {
    const { runtime, executor } = createRuntimeForActionTest(createCombinedDisplayBoundsConfig())
    executor.getDisplayInfo.mockResolvedValue(createMultiDisplayInfo())
    executor.typeText.mockResolvedValue({
      performed: true,
      backend: 'dry-run' as const,
      notes: [],
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'type_text', input: { text: 'hello', x: -100, y: -500, captureAfter: false } }, 'desktop_type_text')

    expect(result.isError).not.toBe(true)
    expect(executor.click).toHaveBeenCalledWith(expect.objectContaining({
      x: -100,
      y: -500,
    }), expect.objectContaining({ signal: undefined }))
    expect(executor.typeText).toHaveBeenCalledTimes(1)

    const structured = result.structuredContent as Record<string, any>
    expect(structured.backendResult.focusDisplayPoint).toMatchObject({
      displayId: 3,
      local: { x: 122, y: 580 },
      backingPixel: { x: 122, y: 580 },
    })
  })

  it('checks scroll coordinates only when both axes are present, including zero', async () => {
    const { runtime, executor } = createRuntimeForActionTest()
    executor.scroll.mockResolvedValue({ performed: true, backend: 'dry-run', notes: [] })
    const execute = createExecuteAction(runtime)
    const partial = await execute({ kind: 'scroll', input: { x: -1, deltaY: 1 } }, 'desktop_scroll')
    const outside = await execute({ kind: 'scroll', input: { x: -1, y: 0, deltaY: 1 } }, 'desktop_scroll')

    expect(partial.structuredContent).toMatchObject({ status: 'executed' })
    expect(outside.structuredContent).toMatchObject({
      status: 'denied',
      policy: { reasons: ['requested coordinate is outside the allowed bounds'] },
    })
    expect(executor.scroll).toHaveBeenCalledOnce()
  })

  it('reports the wrong execution target before missing screenshot issues', async () => {
    const { runtime, executor, session } = createRuntimeForActionTest({ executor: 'linux-x11', approvalMode: 'actions' })
    executor.getExecutionTarget.mockResolvedValue(createLocalExecutionTarget({ sessionTag: runtime.config.sessionTag }))

    const result = await createExecuteAction(runtime)({ kind: 'click', input: { x: 0, y: 0 } }, 'desktop_click')

    expect(result.structuredContent).toMatchObject({
      status: 'denied',
      policy: { reasons: ['desktop tools require a remote linux-x11 execution target'] },
    })
    expect(session.createPendingAction).not.toHaveBeenCalled()
    expect(executor.click).not.toHaveBeenCalled()
  })

  it('denies terminal_exec under linux-x11 when remote execution target is tainted', async () => {
    const { runtime, executor } = createRuntimeForActionTest({
      executor: 'linux-x11',
    })
    executor.getExecutionTarget.mockResolvedValue(createRemoteExecutionTarget({
      tainted: true,
      note: 'remote connection lost',
    }))

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction(
      { kind: 'terminal_exec', input: { command: 'ls -la' } },
      'terminal_exec',
    )

    expect(result.isError).toBe(true)
    const structured = result.structuredContent as Record<string, any>
    expect(structured.status).toBe('denied')
    expect(structured.policy.reasons).toContain('remote runner session is tainted; capture a fresh screenshot before resuming mutations')
    expect(runtime.terminalRunner.execute).not.toHaveBeenCalled()
  })

  it('denies terminal_exec under linux-x11 when screenshot binding issue exists', async () => {
    const { runtime, executor, session } = createRuntimeForActionTest({
      executor: 'linux-x11',
    })
    executor.getExecutionTarget.mockResolvedValue(createRemoteExecutionTarget({
      sessionTag: 'tag-1',
    }))
    session.getLastScreenshot.mockReturnValue({
      path: '/tmp/old.png',
      width: 1280,
      height: 720,
      capturedAt: new Date(Date.now() - 60_000).toISOString(),
      sourceSessionTag: 'tag-different',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction(
      { kind: 'terminal_exec', input: { command: 'ls -la' } },
      'terminal_exec',
    )

    expect(result.isError).toBe(true)
    const structured = result.structuredContent as Record<string, any>
    expect(structured.status).toBe('denied')
    expect(runtime.terminalRunner.execute).not.toHaveBeenCalled()
  })

  it('routes browser DOM mutations through approval and avoids desktop mutation readiness checks', async () => {
    const { runtime, session } = createRuntimeForActionTest({ approvalMode: 'actions', executor: 'auv' })
    session.createPendingAction.mockReturnValue({
      id: 'browser-pending',
      createdAt: new Date().toISOString(),
      toolName: 'browser_dom_set_input_value',
      action: { kind: 'browser_dom_set_input_value', input: { selector: '#name', value: 'AIRI' } },
      context: { available: false, platform: 'win32' },
      policy: { allowed: true, requiresApproval: true, reasons: [], riskLevel: 'medium' },
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'browser_dom_set_input_value', input: { selector: '#name', value: 'AIRI' } }, 'browser_dom_set_input_value')

    expect(result.structuredContent).toMatchObject({ status: 'approval_required', pendingActionId: 'browser-pending' })
    expect(runtime.browserDomBridge.setInputValue).not.toHaveBeenCalled()
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'approval_required', toolName: 'browser_dom_set_input_value' }))
  })

  it('applies denyWindowTitles to the bound browser tab and skips desktop preflight', async () => {
    const { runtime } = createRuntimeForActionTest({
      approvalMode: 'never',
      executor: 'linux-x11',
      denyWindowTitles: ['account settings'],
    })
    runtime.browserDomBridge.getActiveTab = vi.fn().mockResolvedValue({
      id: 42,
      url: 'https://example.com/account',
      title: 'Example Account Settings',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({
      kind: 'browser_dom_set_input_value',
      input: { selector: '#name', value: 'AIRI' },
    }, 'browser_dom_set_input_value')

    expect(result.structuredContent).toMatchObject({ status: 'denied' })
    expect((result.structuredContent as Record<string, any>).policy.reasons).toContain('foreground window denied: Example Account Settings')
    expect(runtime.browserDomBridge.getActiveTab).toHaveBeenCalledWith(undefined)
    expect(runtime.browserDomBridge.setInputValue).not.toHaveBeenCalled()
  })

  it('binds an allowed browser DOM mutation to the policy-checked tab on local linux-x11', async () => {
    const { runtime } = createRuntimeForActionTest({
      approvalMode: 'never',
      executor: 'linux-x11',
    })
    runtime.browserDomBridge.getActiveTab = vi.fn().mockResolvedValue({
      id: 42,
      url: 'https://example.com/account',
      title: 'Example Account',
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({
      kind: 'browser_dom_set_input_value',
      input: { selector: '#name', value: 'AIRI' },
    }, 'browser_dom_set_input_value')

    expect(result.structuredContent).toMatchObject({ status: 'executed' })
    expect(runtime.browserDomBridge.getActiveTab).toHaveBeenCalledWith(undefined)
    expect(runtime.browserDomBridge.setInputValue).toHaveBeenCalledWith(expect.objectContaining({ tabId: 42 }))
  })

  it('fails a browser DOM click when the bridge reports no successful frame', async () => {
    const { runtime, session } = createRuntimeForActionTest({ approvalMode: 'never', executor: 'auv' })
    ;(runtime.browserDomBridge.clickSelector as any).mockResolvedValue({
      targetFrameId: 0,
      targetPoint: { x: 10, y: 20 },
      clickResults: [{ frameId: 0, result: { success: false } }],
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'browser_dom_click', input: { selector: '#submit' } }, 'browser_dom_click')

    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ status: 'failed', action: 'browser_dom_click' })
    expect(session.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'failed', toolName: 'browser_dom_click' }))
  })

  // https://github.com/moeru-ai/airi/pull/3496
  // ROOT CAUSE:
  // Terminal waited for a CDP probe in the shared run state refresh.
  // Terminal now refreshes the facts its policy checks use without probing CDP.
  it('executes Terminal without probing CDP when the AUV desktop surface is unavailable (PR #3496)', async () => {
    const { runtime, executor, cdpBridgeManager } = createRuntimeForActionTest({
      executor: 'auv',
      approvalMode: 'never',
    })
    executor.kind = 'auv'
    runtime.terminalRunner.execute = vi.fn().mockResolvedValue({
      command: 'Write-Output "windows-terminal-ok"',
      exitCode: 0,
      stdout: 'windows-terminal-ok',
      stderr: '',
      durationMs: 15,
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction(
      { kind: 'terminal_exec', input: { command: 'Write-Output "windows-terminal-ok"' } },
      'terminal_exec',
    )

    expect(result.isError).not.toBe(true)
    const structured = result.structuredContent as Record<string, any>
    expect(structured.status).toBe('executed')
    expect(runtime.terminalRunner.execute).toHaveBeenCalledTimes(1)
    expect(cdpBridgeManager.probeAvailability).not.toHaveBeenCalled()
  })

  it('keeps Terminal usable when a real AUV probe fails before it starts', async () => {
    const { runtime, executor, cdpBridgeManager } = createRuntimeForActionTest({
      executor: 'auv',
      approvalMode: 'never',
    })
    executor.getExecutionTarget.mockRejectedValue(new Error('AUV daemon unavailable'))
    executor.getForegroundContext.mockRejectedValue(new Error('AUV daemon unavailable'))
    executor.getDisplayInfo.mockRejectedValue(new Error('AUV daemon unavailable'))
    runtime.terminalRunner.execute = vi.fn().mockResolvedValue({
      command: 'Write-Output "terminal-survives-auv"',
      exitCode: 0,
      stdout: 'terminal-survives-auv',
      stderr: '',
      durationMs: 3,
      timedOut: false,
    })

    const result = await createExecuteAction(runtime)(
      { kind: 'terminal_exec', input: { command: 'Write-Output "terminal-survives-auv"' } },
      'terminal_exec',
    )

    expect(result.structuredContent).toMatchObject({ status: 'executed' })
    expect(runtime.terminalRunner.execute).toHaveBeenCalledOnce()
    expect(cdpBridgeManager.probeAvailability).not.toHaveBeenCalled()
  })

  it('records dispatch before the backend runs and reuses that id on the result', async () => {
    const { runtime, executor, session } = createRuntimeForActionTest()
    executor.wait.mockImplementation(async () => {
      expect(session.record).toHaveBeenCalledWith(expect.objectContaining({ event: 'dispatching' }))
      return { performed: true, backend: 'dry-run', notes: [] }
    })

    const executeAction = createExecuteAction(runtime)
    const result = await executeAction({ kind: 'wait', input: { durationMs: 0 } }, 'computer_act')
    const dispatch = session.record.mock.calls.find(call => call[0].event === 'dispatching')?.[0]
    const executed = session.record.mock.calls.find(call => call[0].event === 'executed')?.[0]

    expect(result.isError).not.toBe(true)
    expect(dispatch?.result.dispatchId).toEqual(expect.any(String))
    expect(executed?.result.dispatchId).toBe(dispatch?.result.dispatchId)
  })

  // https://github.com/moeru-ai/airi/pull/3578
  // The audit write can finish after cancellation was received.
  it('settles the marker without running a cancelled action', async () => {
    const { runtime, executor, session } = createRuntimeForActionTest()
    const controller = new AbortController()
    session.record.mockImplementation(async (entry) => {
      if (entry.event === 'dispatching')
        controller.abort(new Error('Cancelled during dispatch audit'))
    })

    const result = await createExecuteAction(runtime)({ kind: 'wait', input: { durationMs: 0 } }, 'computer_act', {
      executionSignal: controller.signal,
    })

    const marker = session.record.mock.calls.find(([entry]) => entry.event === 'dispatching')?.[0]
    expect(marker?.result?.dispatchId).toEqual(expect.any(String))
    expect(executor.wait).not.toHaveBeenCalled()
    expect(result.structuredContent).toMatchObject({ status: 'denied', execution: { dispatch: 'not_started' } })
    expect(session.record).toHaveBeenLastCalledWith(expect.objectContaining({
      event: 'denied',
      result: expect.objectContaining({ dispatchId: marker?.result?.dispatchId, noNewDispatch: true }),
    }))
  })
})
