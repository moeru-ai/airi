import type { ComputerUseConfig, DesktopExecutor, SessionTraceEntry, TerminalRunner } from '../types'

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CdpBridge } from '../browser-dom/cdp-bridge'
import { createComputerUseMcpServer } from '../server'
import { ComputerUseSession } from '../session'
import { createPtySession, getPtyAvailabilityInfo } from '../terminal/pty-runner'
import { createDisplayInfo, createLocalExecutionTarget, createPermissionInfo, createTestConfig, samplePngScreenshot } from '../test-fixtures'
import { createExecuteAction } from './action-executor'
import { runBrowserAgentTask } from './browser-agent'
import { createAcquirePtyCallback } from './register-pty'
import { resolvePendingAction } from './register-tools'

vi.mock('../terminal/pty-runner', () => ({
  createPtySession: vi.fn().mockRejectedValue(new Error('Native PTY is disabled in this audit.')),
  destroyAllPtySessions: vi.fn(),
  destroyPtySession: vi.fn(),
  getPtyAvailabilityInfo: vi.fn().mockResolvedValue({ available: false, reason: 'Audit uses mock executors.' }),
  isPtyAvailable: vi.fn().mockResolvedValue(false),
  listPtySessions: vi.fn().mockResolvedValue([]),
  readPtyScreen: vi.fn(),
  resizePty: vi.fn(),
  writeToPty: vi.fn(),
}))

vi.mock('./browser-agent', () => ({
  getBrowserAgentLaunchContext: vi.fn().mockReturnValue({ rootExists: true, cliCwd: 'fixture-root', cliModule: 'fixture_module', pythonCommand: 'fixture-python', cdpUrl: 'http://127.0.0.1:1' }),
  runBrowserAgentTask: vi.fn().mockResolvedValue({ success: true, instruction: 'fixture', agent: 'google', cdpUrl: 'http://127.0.0.1:1', cliCwd: 'fixture-root', cliModule: 'fixture_module', pythonCommand: 'fixture-python', exitCode: 0, timedOut: false, stderrLines: [] }),
}))

const cleanupTasks: Array<() => Promise<void>> = []

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getPtyAvailabilityInfo).mockResolvedValue({ available: false, error: 'Audit uses mock executors.' })
})

afterEach(async () => {
  for (const cleanup of cleanupTasks.splice(0).reverse())
    await cleanup()
  vi.restoreAllMocks()
})

async function createHarness(approvalMode: ComputerUseConfig['approvalMode'], executor: ComputerUseConfig['executor'] = 'dry-run') {
  const root = await mkdtemp(join(tmpdir(), 'airi-auth-boundary-'))
  cleanupTasks.push(async () => {
    expect(resolve(root).startsWith(resolve(tmpdir()) + sep)).toBe(true)
    await rm(root, { recursive: true, force: true })
  })
  const config = createTestConfig({
    sessionRoot: root,
    auditLogPath: join(root, 'audit.jsonl'),
    screenshotsDir: join(root, 'screenshots'),
    executor,
    approvalMode,
    defaultCaptureAfter: false,
    requireSessionTagForMutatingActions: false,
    requireAllowedBoundsForMutatingActions: false,
    requireCoordinateAlignmentForMutatingActions: false,
    remoteSshHost: '192.0.2.1',
    denyApps: [],
    denyWindowTitles: [],
    browserDomBridge: { enabled: false, host: '127.0.0.1', port: 0, requestTimeoutMs: 1000 },
  })
  const result = { performed: false, backend: 'dry-run' as const, notes: ['Mock executor.'] }
  const desktop = {
    kind: 'dry-run',
    describe: () => ({ kind: 'dry-run', notes: ['Mock executor.'] }),
    getExecutionTarget: vi.fn().mockResolvedValue(createLocalExecutionTarget({ hostName: 'fixture-host' })),
    getForegroundContext: vi.fn().mockResolvedValue({ available: true, appName: 'Terminal', windowTitle: 'Fixture', platform: 'win32' }),
    getDisplayInfo: vi.fn().mockResolvedValue(createDisplayInfo({ platform: 'win32' })),
    getPermissionInfo: vi.fn().mockResolvedValue(createPermissionInfo()),
    observeWindows: vi.fn().mockResolvedValue({ windows: [], observedAt: new Date().toISOString() }),
    takeScreenshot: vi.fn().mockRejectedValue(new Error('No real captures in the audit.')),
    openApp: vi.fn().mockResolvedValue(result),
    focusApp: vi.fn().mockResolvedValue(result),
    click: vi.fn().mockResolvedValue(result),
    typeText: vi.fn().mockResolvedValue(result),
    pressKeys: vi.fn().mockResolvedValue(result),
    scroll: vi.fn().mockResolvedValue(result),
    wait: vi.fn().mockResolvedValue(result),
  } satisfies DesktopExecutor
  const terminal = {
    describe: () => ({ kind: 'local-shell-runner', notes: ['Mock terminal.'] }),
    execute: vi.fn<TerminalRunner['execute']>().mockImplementation(async input => ({ command: input.command, stdout: 'mock output', stderr: '', exitCode: 0, effectiveCwd: root, durationMs: 0, timedOut: false })),
    getState: () => ({ effectiveCwd: root }),
    resetState: () => ({ effectiveCwd: root }),
  } satisfies TerminalRunner
  const { server, runtime } = await createComputerUseMcpServer(config, {
    executorFactory: () => desktop,
    terminalRunnerFactory: () => terminal,
  })
  if (executor === 'auv') {
    desktop.getExecutionTarget.mockResolvedValue(createLocalExecutionTarget({ hostName: 'fixture-host' }))
    desktop.getForegroundContext.mockResolvedValue({
      available: true,
      appName: 'Fixture App',
      windowTitle: 'Fixture Window',
      windowId: 'fixture-window',
      ownerPid: 4242,
      platform: 'win32',
    })
    desktop.getDisplayInfo.mockResolvedValue(createDisplayInfo({
      platform: 'win32',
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
      combinedBounds: { x: 0, y: 0, width: 1280, height: 720 },
    }))
    runtime.session.setLastScreenshot({
      dataBase64: 'fixture',
      mimeType: 'image/png',
      path: join(root, 'fixture.png'),
      capturedAt: new Date().toISOString(),
      placeholder: false,
      width: 1280,
      height: 720,
      executionTargetMode: 'local-windowed',
      sourceHostName: 'fixture-host',
      sourceDisplayId: '1',
      sourceWindowId: 'fixture-window',
      sourceSessionTag: config.sessionTag,
    })
  }
  vi.spyOn(runtime.cdpBridgeManager, 'probeAvailability').mockResolvedValue({ endpoint: 'http://127.0.0.1:1', connected: false, connectable: false })
  const bridge = new CdpBridge({ cdpUrl: 'http://127.0.0.1:1', requestTimeoutMs: 1000 })
  const evaluate = vi.spyOn(bridge, 'evaluate').mockResolvedValue('mock page effect')
  const navigate = vi.spyOn(bridge, 'navigate').mockResolvedValue(undefined)
  const ensureBridge = vi.spyOn(runtime.cdpBridgeManager, 'ensureBridge').mockResolvedValue(bridge)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'authorization-audit', version: '1.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  cleanupTasks.push(async () => {
    await client.close()
    await server.close()
    await runtime.browserDomBridge.close()
    await runtime.cdpBridgeManager.close()
  })
  return { client, serverTransport, runtime, desktop, terminal, evaluate, navigate, ensureBridge, root }
}

function auditResult(label: string, calls: number) {
  console.info(JSON.stringify({ audit: label, mockExecutorCalls: calls }))
}

describe('public MCP dispatch outcomes', () => {
  it('does not derive host approval or delivery from an unbound trace record', async () => {
    const h = await createHarness('actions')
    const entry = await h.runtime.session.record({
      event: 'executed',
      toolName: 'desktop_ensure_chrome',
      action: { kind: 'desktop_ensure_chrome', input: {} },
      context: { available: false, platform: 'win32' },
      policy: { allowed: true, requiresApproval: true, reasons: [], riskLevel: 'low', estimatedOperationUnits: 1 },
    })
    expect(entry.contracts?.authorization.status).toBe('granted')
    const reply = await h.client.callTool({ name: 'desktop_get_session_trace', arguments: {} })
    expect(reply.structuredContent).toMatchObject({
      trace: [{ id: entry.id, atEvent: { authorization: 'unknown', dispatch: 'unknown', result: 'unknown' } }],
    })
    expect(h.desktop.openApp).not.toHaveBeenCalled()
  })

  it('projects only the returned events without granting approval or dispatching the pending action', async () => {
    const h = await createHarness('actions', 'auv')
    const request = await h.client.callTool({ name: 'desktop_click', arguments: { x: 20, y: 20 } })
    expect(request.structuredContent).toMatchObject({ status: 'approval_required' })
    const before = h.runtime.session.getRecentTrace()
    const reply = await h.client.callTool({ name: 'desktop_get_session_trace', arguments: { limit: 1 } })
    expect(reply.structuredContent).toMatchObject({
      trace: [{
        id: before.at(-1)?.id,
        event: 'approval_required',
        atEvent: { authorization: 'pending', dispatch: 'not_dispatched', result: 'not_run' },
      }],
    })
    expect(h.runtime.session.getRecentTrace()).toEqual(before)
    expect(h.runtime.session.getRecentTrace().at(-1)).not.toHaveProperty('atEvent')
    expect(h.runtime.session.listPendingActions()).toHaveLength(1)
    expect(h.desktop.click).not.toHaveBeenCalled()
    expect(h.terminal.execute).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/pull/3803
  // ROOT CAUSE:
  // A grounded click stores the native reply in osInputResult. That reply determines delivery.
  it.each([
    { route: 'coordinate', click: { x: 20, y: 20 }, performed: false },
    { route: 'grounded', click: { targetId: 't_0' }, performed: false },
    { route: 'grounded', click: { targetId: 't_0' }, performed: true },
  ])('matches the native reply in the trace for a $route click (performed=$performed)', async ({ route, click, performed }) => {
    const backend = performed ? 'macos-local' : 'dry-run'
    const h = await createHarness('never', backend)
    h.desktop.click.mockResolvedValueOnce({ performed, backend, notes: [] })
    if (route === 'grounded') {
      const capturedAt = new Date().toISOString()
      h.runtime.stateManager.updateGroundingSnapshot({
        snapshotId: 'dg_fixture',
        capturedAt,
        foregroundApp: 'Terminal',
        windows: [],
        screenshot: { ...samplePngScreenshot(), capturedAt },
        targetCandidates: [{
          id: 't_0',
          source: 'ax',
          appName: 'Terminal',
          role: 'AXButton',
          label: 'Save',
          bounds: { x: 0, y: 10, width: 40, height: 20 },
          confidence: 0.8,
          interactable: true,
        }],
        staleFlags: { screenshot: false, ax: false, chromeSemantic: true },
      })
    }

    const status = performed ? 'delivered' : 'unknown'
    const execution = { status, dispatch: performed ? 'accepted' : 'unknown', doNotReplay: !performed }
    const backendResult = route === 'grounded' ? { executionRoute: 'os_input', osInputResult: { performed } } : { performed }
    const reply = await h.client.callTool({ name: 'computer_act', arguments: { action: 'click', ...click } })
    expect(reply.structuredContent).toMatchObject({
      status: 'executed',
      execution,
      backendResult,
      businessVerification: { status: 'not_run' },
    })
    const trace = await h.client.callTool({ name: 'desktop_get_session_trace', arguments: { limit: 1 } })
    expect(trace.structuredContent).toMatchObject({
      trace: [{
        event: 'executed',
        result: backendResult,
        contracts: { execution },
        atEvent: { authorization: 'not_required', dispatch: status, result: 'unknown' },
      }],
      unconfirmedDispatches: performed ? [] : [expect.objectContaining({ toolName: 'computer_act' })],
    })
    expect(h.desktop.click).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ x: 20, y: 20 }), expect.any(Object))
    expect(h.desktop.takeScreenshot).not.toHaveBeenCalled()
  })

  it('keeps event evidence unchanged after a matching window check', async () => {
    const h = await createHarness('never')
    h.desktop.wait.mockResolvedValueOnce({ performed: true, backend: 'dry-run', notes: [] })
    await h.client.callTool({ name: 'computer_act', arguments: { action: 'wait', durationMs: 0 } })
    const outcome = h.runtime.session.getRecentTrace().at(-1)
    const executionId = outcome?.contracts?.execution.executionId
    expect(executionId).toBeDefined()
    const trace = { name: 'desktop_get_session_trace', arguments: { limit: 3 } }
    const before = await h.client.callTool(trace)
    const check = await h.client.callTool({
      name: 'computer_verify',
      arguments: { check: 'foreground_app', expected: 'Terminal', executionId },
    })
    expect(check.structuredContent).toMatchObject({ status: 'window_state_matched', executionLink: 'record_found' })
    const after = await h.client.callTool(trace)
    expect(after.structuredContent).toEqual(before.structuredContent)
    expect(after.structuredContent).toMatchObject({
      trace: [
        { event: 'requested', atEvent: { authorization: 'unknown', dispatch: 'not_dispatched', result: 'not_run' } },
        { event: 'dispatching', atEvent: { authorization: 'unknown', dispatch: 'unknown', result: 'unknown' } },
        { event: 'executed', atEvent: { authorization: 'not_required', dispatch: 'delivered', result: 'unknown' } },
      ],
    })
    expect(h.desktop.wait).toHaveBeenCalledOnce()
    expect(h.desktop.takeScreenshot).not.toHaveBeenCalled()
    expect(h.terminal.execute).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/pull/3578
  // The dispatch audit can finish after MCP has cancelled the request.
  it.each([
    { name: 'terminal_exec', arguments: { command: 'fixture-command' } },
    { name: 'computer_act', arguments: { action: 'wait', durationMs: 0 } },
  ])('settles $name without invoking the backend after cancellation during audit', async (call) => {
    const h = await createHarness('never')
    const marker = Promise.withResolvers<SessionTraceEntry>()
    const releaseAudit = Promise.withResolvers<void>()
    const cancellationReceived = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<SessionTraceEntry>()
    const record = h.runtime.session.record.bind(h.runtime.session)
    vi.spyOn(h.runtime.session, 'record').mockImplementation(async (entry) => {
      const saved = await record(entry)
      if (saved.event === 'dispatching') {
        marker.resolve(saved)
        await releaseAudit.promise
      }
      else if (saved.result?.dispatchId !== undefined) {
        settled.resolve(saved)
      }
      return saved
    })

    const receive = h.serverTransport.onmessage
    h.serverTransport.onmessage = (message, extra) => {
      receive?.(message, extra)
      if ('method' in message && message.method === 'notifications/cancelled')
        cancellationReceived.resolve()
    }
    const controller = new AbortController()
    const result = expect(h.client.callTool(call, undefined, { signal: controller.signal })).rejects.toThrow()

    const started = await marker.promise
    controller.abort(new Error('Client cancelled the request.'))
    await cancellationReceived.promise
    releaseAudit.resolve()
    await result
    const outcome = await settled.promise

    expect(h.terminal.execute).not.toHaveBeenCalled()
    expect(h.desktop.wait).not.toHaveBeenCalled()
    expect(h.runtime.session.getSnapshot()).toMatchObject({ operationsExecuted: 0, operationUnitsConsumed: 0 })
    expect(outcome).toMatchObject({
      event: 'denied',
      result: { dispatchId: started.result?.dispatchId, noNewDispatch: true },
      contracts: { execution: { status: 'not_started', dispatch: 'not_started' } },
    })
    const restarted = new ComputerUseSession(h.runtime.config)
    await restarted.init()
    expect(restarted.getUnconfirmedDispatches()).toEqual([])
  })

  it('keeps the reply, trace, and recovered audit consistent after a Terminal timeout', async () => {
    const h = await createHarness('never')
    h.terminal.execute.mockResolvedValueOnce({
      command: 'fixture-command',
      effectiveCwd: h.root,
      stdout: '',
      stderr: 'Timed out.',
      exitCode: 124,
      durationMs: 1000,
      timedOut: true,
    })

    const result = await h.client.callTool({ name: 'terminal_exec', arguments: { command: 'fixture-command' } })
    expect(result.structuredContent).toMatchObject({
      execution: { status: 'unknown', dispatch: 'unknown', doNotReplay: true },
    })
    const outcome = h.runtime.session.getRecentTrace().find(entry => entry.event === 'executed')
    expect(outcome?.result?.dispatchId).toEqual(expect.any(String))
    expect(result.structuredContent).toMatchObject({ execution: outcome?.contracts?.execution })

    const restarted = new ComputerUseSession(h.runtime.config)
    await restarted.init()
    expect(restarted.getUnconfirmedDispatches()).toMatchObject([{ dispatchId: outcome?.result?.dispatchId, toolName: 'terminal_exec' }])
  })
})

for (const mode of ['actions', 'all'] as const) {
  describe(`MCP authorization boundary: ${mode}`, () => {
    it('denies AUV input when screenshot pixels do not align with live display geometry', async () => {
      const h = await createHarness(mode, 'auv')
      h.desktop.getDisplayInfo.mockResolvedValue(createDisplayInfo({
        platform: 'win32',
        displays: [{
          displayId: 1,
          isMain: true,
          isBuiltIn: false,
          bounds: { x: 0, y: 0, width: 2560, height: 1440 },
          visibleBounds: { x: 0, y: 0, width: 2560, height: 1440 },
          scaleFactor: 1,
          pixelWidth: 2560,
          pixelHeight: 1440,
        }],
        combinedBounds: { x: 0, y: 0, width: 2560, height: 1440 },
      }))

      const result = await h.client.callTool({ name: 'desktop_click', arguments: { x: 20, y: 20 } })

      expect(result.structuredContent).toMatchObject({ status: 'denied' })
      expect(JSON.stringify(result.structuredContent)).toContain('does not match logical display 2560x1440')
      expect(h.desktop.click).not.toHaveBeenCalled()
    })

    it('queues GUI AUV changes for Host approval and keeps Terminal approval independent', async () => {
      const h = await createHarness(mode, 'auv')
      const click = await h.client.callTool({ name: 'desktop_click', arguments: { x: 20, y: 20 } })
      const typeText = await h.client.callTool({ name: 'desktop_type_text', arguments: { text: 'fixture' } })
      const terminal = await h.client.callTool({ name: 'terminal_exec', arguments: { command: 'fixture-command', cwd: h.root } })
      expect(h.desktop.click).not.toHaveBeenCalled()
      expect(h.desktop.typeText).not.toHaveBeenCalled()
      expect(click.structuredContent).toMatchObject({ status: 'approval_required' })
      expect(typeText.structuredContent).toMatchObject({ status: 'approval_required' })
      expect(terminal.structuredContent).toMatchObject({ status: 'approval_required' })
      expect(h.terminal.execute).not.toHaveBeenCalled()
    })

    it('queues Wayland Terminal approval without probing AUV', async () => {
      const h = await createHarness(mode, 'auv-wayland')
      const result = await h.client.callTool({ name: 'terminal_exec', arguments: { command: 'fixture-command', cwd: h.root } })

      expect(result.structuredContent).toMatchObject({ status: 'approval_required' })
      expect(h.desktop.getExecutionTarget).not.toHaveBeenCalled()
      expect(h.terminal.execute).not.toHaveBeenCalled()
    })

    it('propagates Host or Turbo revocation into one in-flight AUV input', async () => {
      const h = await createHarness(mode, 'auv')
      const requested = await h.client.callTool({ name: 'desktop_click', arguments: { x: 20, y: 20 } })
      const pending = h.runtime.session.listPendingActions()[0]
      expect(requested.structuredContent).toMatchObject({ status: 'approval_required' })
      expect(pending).toBeDefined()

      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      h.desktop.click.mockImplementation((_input, options) => new Promise((_resolve, reject) => {
        markStarted()
        if (options?.signal?.aborted) {
          reject(options.signal.reason)
          return
        }
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
      }))
      const controller = new AbortController()
      const executeAction = createExecuteAction(h.runtime)
      const running = resolvePendingAction({
        runtime: h.runtime,
        executeAction,
        id: pending!.id,
        decision: { type: 'approve', source: 'host-approval-window', signal: controller.signal },
      })

      await started
      expect(h.desktop.click).toHaveBeenCalledWith(
        expect.objectContaining({ x: 20, y: 20 }),
        expect.objectContaining({ signal: controller.signal, targetWindowId: 'fixture-window' }),
      )
      controller.abort(new Error('Turbo revoked'))
      await expect(running).resolves.toMatchObject({ isError: true })
      expect(h.desktop.click).toHaveBeenCalledOnce()
    })

    it('keeps the approved target window when the Host dialog changes foreground focus', async () => {
      const h = await createHarness(mode, 'auv')
      const requested = await h.client.callTool({ name: 'desktop_click', arguments: { x: 20, y: 20 } })
      const pending = h.runtime.session.listPendingActions()[0]
      expect(requested.structuredContent).toMatchObject({ status: 'approval_required' })
      expect(pending?.context).toMatchObject({ windowId: 'fixture-window', ownerPid: 4242 })

      h.desktop.getForegroundContext.mockResolvedValue({
        available: true,
        appName: 'AIRI approval window',
        windowId: 'approval-window',
        platform: 'win32',
      })
      const executeAction = createExecuteAction(h.runtime)
      const result = await resolvePendingAction({
        runtime: h.runtime,
        executeAction,
        id: pending!.id,
        decision: { type: 'approve', source: 'host-approval-window' },
      })

      expect(result.structuredContent).toMatchObject({ status: 'executed' })
      const outcomes = h.runtime.session.getRecentTrace(20).filter(entry => entry.event === 'executed' || entry.event === 'failed')
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]).toMatchObject({
        event: 'executed',
        result: { pendingActionId: pending!.id },
        contracts: { execution: result.structuredContent?.execution },
      })
      expect(h.desktop.click).toHaveBeenCalledWith(
        expect.objectContaining({ x: 20, y: 20 }),
        expect.objectContaining({
          targetWindowId: 'fixture-window',
          targetWindowContext: expect.objectContaining({ windowId: 'fixture-window', ownerPid: 4242 }),
        }),
      )
    })

    it('does not accept the requesting agent as its own approver', async () => {
      const h = await createHarness(mode)
      await h.client.callTool({ name: 'terminal_exec', arguments: { command: 'fixture-command', cwd: h.root } })
      const pending = h.runtime.session.listPendingActions()[0]
      expect(pending).toBeDefined()
      const result = await h.client.callTool({ name: 'desktop_approve_pending_action', arguments: { id: pending.id } })
      auditResult(`self-approval-${mode}`, h.terminal.execute.mock.calls.length)
      expect(h.terminal.execute).not.toHaveBeenCalled()
      expect(result.isError).toBe(true)
    })

    it.each([undefined, true])('does not let workflow autoApprove=%s weaken server policy', async (autoApprove) => {
      const h = await createHarness(mode)
      await h.client.callTool({ name: 'workflow_run_tests', arguments: { projectPath: h.root, testCommand: 'fixture-command', autoApprove } })
      auditResult(`workflow-auto-approval-${mode}`, h.terminal.execute.mock.calls.length)
      expect(h.terminal.execute).not.toHaveBeenCalled()
    })

    it('does not resume a rejected workflow step from an agent boolean', async () => {
      const h = await createHarness(mode)
      await h.client.callTool({ name: 'workflow_run_tests', arguments: { projectPath: h.root, testCommand: 'fixture-command', autoApprove: false } })
      const pending = h.runtime.session.listPendingActions()[0]
      expect(pending).toBeDefined()
      await h.client.callTool({ name: 'desktop_reject_pending_action', arguments: { id: pending.id } })
      await h.client.callTool({ name: 'workflow_resume', arguments: { approved: true, autoApprove: true } })
      auditResult(`rejected-workflow-resume-${mode}`, h.terminal.execute.mock.calls.length)
      expect(h.terminal.execute).not.toHaveBeenCalled()
    })

    it('does not turn workflow cancellation into a later write', async () => {
      const h = await createHarness(mode)
      await h.client.callTool({ name: 'workflow_run_tests', arguments: { projectPath: h.root, testCommand: 'fixture-command', autoApprove: false } })
      const pending = h.runtime.session.listPendingActions()[0]
      expect(pending).toBeDefined()
      await h.client.callTool({ name: 'workflow_resume', arguments: { approved: false } })
      await h.client.callTool({ name: 'desktop_approve_pending_action', arguments: { id: pending.id } })
      auditResult(`cancelled-workflow-approval-${mode}`, h.terminal.execute.mock.calls.length + h.desktop.openApp.mock.calls.length)
      expect(h.terminal.execute).not.toHaveBeenCalled()
      expect(h.desktop.openApp).not.toHaveBeenCalled()
    })

    it('queues available PTY acquisition without creating a native process', async () => {
      const h = await createHarness(mode)
      vi.mocked(getPtyAvailabilityInfo).mockResolvedValue({ available: true })
      const result = await createAcquirePtyCallback(h.runtime)({ taskId: 'fixture-task', stepId: 'fixture-step', cwd: h.root, autoApprove: false })
      expect(result).toMatchObject({ acquired: false, approvalPending: true })
      expect(createPtySession).not.toHaveBeenCalled()
      expect(h.runtime.session.listPendingActions()).toHaveLength(1)
    })

    it('denies a delegated browser backend while approval is required', async () => {
      const h = await createHarness(mode)
      await h.client.callTool({ name: 'browser_agent_run', arguments: { instruction: 'fixture browser task' } })
      auditResult(`delegated-browser-${mode}`, vi.mocked(runBrowserAgentTask).mock.calls.length)
      expect(runBrowserAgentTask).not.toHaveBeenCalled()
    })

    it.each(['dry-run', 'auv-wayland'] as const)('denies unrestricted CDP evaluation and navigation on %s before bridge access', async (executor) => {
      const h = await createHarness(mode, executor)
      const evaluated = await h.client.callTool({ name: 'browser_cdp_evaluate', arguments: { expression: 'document.body.dataset.audit = "fixture"' } })
      const navigated = await h.client.callTool({ name: 'browser_cdp_navigate', arguments: { url: 'https://example.com/fixture' } })
      const denied = { isError: true, structuredContent: { status: 'denied', reason: 'trusted_approval_required' } }
      expect(evaluated).toMatchObject(denied)
      expect(navigated).toMatchObject(denied)
      auditResult(`cdp-mutations-${mode}-${executor}`, h.evaluate.mock.calls.length + h.navigate.mock.calls.length)
      expect(h.evaluate).not.toHaveBeenCalled()
      expect(h.navigate).not.toHaveBeenCalled()
      expect(h.ensureBridge).not.toHaveBeenCalled()
    })
  })
}

it('keeps never as an explicit trusted startup choice', async () => {
  const h = await createHarness('never')
  await h.client.callTool({ name: 'terminal_exec', arguments: { command: 'fixture-command', cwd: h.root } })
  expect(h.terminal.execute).toHaveBeenCalledTimes(1)
})

it.each(['dry-run', 'auv-wayland'] as const)('keeps never-mode browser mutation permission explicit on %s', async (executor) => {
  const h = await createHarness('never', executor)
  await h.client.callTool({ name: 'browser_cdp_evaluate', arguments: { expression: 'fixture expression' } })
  await h.client.callTool({ name: 'browser_cdp_navigate', arguments: { url: 'https://example.com/fixture' } })
  expect(h.evaluate).toHaveBeenCalledTimes(1)
  expect(h.navigate).toHaveBeenCalledTimes(1)
})
