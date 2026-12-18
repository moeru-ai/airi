import type { CdpBridge } from '../browser-dom/cdp-bridge'
import type { DesktopGroundingSnapshot, DesktopTargetCandidate } from '../desktop-grounding-types'
import type { ExecutorActionResult, ExecutorCallOptions } from '../types'
import type { ComputerUseServerRuntime } from './runtime'

import { errorMessageFrom } from '@moeru/std'
import { differenceInMilliseconds } from 'date-fns'

import { appNamesMatch } from '../app-aliases'
import { decideBrowserAction } from '../browser-action-router'
import { getUnsupportedBrowserDomActions, isBrowserDomActionSupported } from '../browser-dom/capabilities'
import { captureDesktopGrounding } from '../desktop-grounding'
import { isDeniedWindowTitle } from '../policy'
import { boundsIoU, resolveSnapByCandidate } from '../snap-resolver'
import { sleep } from '../utils/sleep'
import { assertApprovedForeground } from './approved-foreground'
import { decideDesktopExecutionMode } from './desktop-scheduler'

const DESKTOP_CLICK_SNAPSHOT_MAX_AGE_MS = 5000
const BOUND_REFRESH_MIN_IOU = 0.85

export interface DesktopClickTargetExecution {
  summary: string
  backendResult: Record<string, unknown>
}

export async function executeDesktopClickTarget(
  runtime: ComputerUseServerRuntime,
  input: {
    candidateId: string
    clickCount?: number
    button?: 'left' | 'right' | 'middle'
  },
  reserveOperation: () => void,
  executorOptions: ExecutorCallOptions = {},
  policyOptions: { browserDomTabId?: number, browserDomPageUrl?: string, denyWindowTitles?: string[] } = {},
): Promise<DesktopClickTargetExecution> {
  const { clickCount, button } = input
  let candidateId = input.candidateId
  const state = runtime.stateManager.getState()

  if (!state.lastGroundingSnapshot) {
    throw new Error('No computer_observe snapshot available. Call computer_observe first to get a list of target candidates.')
  }

  let snapshot = state.lastGroundingSnapshot
  const boundGrounding = executorOptions.boundGrounding
  let candidate = snapshot.targetCandidates.find(item => item.id === candidateId)

  if (boundGrounding) {
    if (snapshot.snapshotId !== boundGrounding.snapshotId) {
      throw new Error(`Grounding snapshot changed during approval. Expected "${boundGrounding.snapshotId}", but the current snapshot is "${snapshot.snapshotId}". Call computer_observe and request approval again.`)
    }
    if (boundGrounding.candidateId !== candidateId) {
      throw new Error(`Prepared grounding candidate "${boundGrounding.candidateId}" does not match the requested candidate "${candidateId}".`)
    }
    if (!candidate || candidate.label.trim() !== boundGrounding.candidateLabel) {
      throw new Error(`Grounding candidate "${boundGrounding.candidateId}" in snapshot "${boundGrounding.snapshotId}" no longer matches the prepared target "${boundGrounding.candidateLabel}". Call computer_observe and request approval again.`)
    }
  }

  if (state.lastClickedCandidateId === candidateId) {
    throw new Error(`You already clicked candidate "${candidateId}" without calling computer_observe again. Call computer_observe to refresh the state before clicking the same target.`)
  }

  const snapshotAge = differenceInMilliseconds(new Date(), new Date(snapshot.capturedAt))
  const needsRefresh = snapshotAge > DESKTOP_CLICK_SNAPSHOT_MAX_AGE_MS
  if (needsRefresh && !boundGrounding)
    throw new Error(`Grounding snapshot "${snapshot.snapshotId}" is ${Math.round(snapshotAge / 1000)}s old. Call computer_observe to get a fresh snapshot before clicking.`)
  if (!candidate)
    throw new Error(`Candidate "${candidateId}" not found in snapshot "${snapshot.snapshotId}". Available candidates: ${snapshot.targetCandidates.map(candidate => candidate.id).join(', ')}`)

  reserveOperation()
  if (needsRefresh && boundGrounding) {
    const refreshed = await refreshBoundGroundingTarget(runtime, boundGrounding.candidateLabel, candidate)
    snapshot = refreshed.snapshot
    candidateId = refreshed.candidate.id
    candidate = refreshed.candidate
    runtime.stateManager.updateGroundingSnapshot(snapshot)
  }

  const snap = resolveSnapByCandidate(candidateId, snapshot)
  const intent = {
    mode: 'execute' as const,
    candidateId,
    rawPoint: snap.rawPoint,
    snappedPoint: snap.snappedPoint,
    source: snap.source,
    confidence: candidate?.confidence ?? 0,
    path: [
      { x: snap.snappedPoint.x, y: snap.snappedPoint.y, delayMs: 0 },
    ],
    phase: 'executing' as const,
  }

  runtime.stateManager.updatePointerIntent(intent)

  let executionRoute = 'os_input'
  let routeNote = ''
  let routeReason = 'candidate not found'
  let osInputResult: ExecutorActionResult | undefined
  let executionMode: 'background' | 'browser_surface' | 'foreground' = 'foreground'
  let executionModeReason = 'A grounded target click uses native input and needs foreground access'
  let fallbackForegroundApp: string | undefined

  const executeOsClick = async () => {
    await assertApprovedForeground(runtime, executorOptions.approvedForeground)
    const result = await runtime.executor.click({
      x: snap.snappedPoint.x,
      y: snap.snappedPoint.y,
      button: button || 'left',
      clickCount: clickCount ?? 1,
      pointerTrace: intent.path,
    }, executorOptions)
    runtime.session.setPointerPosition({ x: snap.snappedPoint.x, y: snap.snappedPoint.y })
    return result
  }

  const assertForegroundPolicyContext = async () => {
    const denyWindowTitles = policyOptions.denyWindowTitles ?? []
    if (denyWindowTitles.length === 0)
      return

    const foreground = await runtime.executor.getForegroundContext()
    if (!foreground.available || !foreground.windowTitle) {
      throw new Error('The target window title is unavailable for denyWindowTitles policy; no click was sent.')
    }
    if (isDeniedWindowTitle(foreground.windowTitle, denyWindowTitles)) {
      throw new Error(`The target window is denied by policy: ${foreground.windowTitle}`)
    }
  }

  const assertBrowserTabPolicyContext = async () => {
    const tabId = policyOptions.browserDomTabId
    if (tabId === undefined) {
      throw new Error('The grounded browser tab could not be bound to the click; call desktop_observe again before clicking.')
    }

    const tab = await runtime.browserDomBridge.getActiveTab(tabId)
    if (!tab || typeof tab !== 'object' || tab.id !== tabId) {
      throw new Error('The grounded browser tab is no longer available; call desktop_observe again before clicking.')
    }
    if (policyOptions.browserDomPageUrl && tab.url !== policyOptions.browserDomPageUrl) {
      throw new Error('The grounded browser page changed after observation; call desktop_observe again before clicking.')
    }
    const denyWindowTitles = policyOptions.denyWindowTitles ?? []
    if (denyWindowTitles.length > 0) {
      if (typeof tab.title !== 'string' || !tab.title) {
        throw new Error('The target browser tab title is unavailable for denyWindowTitles policy; no click was sent.')
      }
      if (isDeniedWindowTitle(tab.title, denyWindowTitles)) {
        throw new Error(`The target browser tab is denied by policy: ${tab.title}`)
      }
    }
  }

  const ensureForegroundForOsInput = async () => {
    const sessionCtrl = runtime.desktopSessionController
    const activeSession = sessionCtrl.getSession()
    if (!activeSession?.controlledApp) {
      const candidateApp = candidate?.appName?.trim()
      if (!candidateApp || candidateApp === 'unknown') {
        throw new Error('A grounded target click cannot fall back to OS input without a controlled app session or a concrete target app.')
      }

      const currentForeground = await runtime.executor.getForegroundContext()
      if (currentForeground.available && currentForeground.appName === candidateApp) {
        fallbackForegroundApp = candidateApp
        await assertForegroundPolicyContext()
        return
      }

      await runtime.executor.focusApp({ app: candidateApp }, executorOptions)
      fallbackForegroundApp = candidateApp
      await sleep(200)
      await assertForegroundPolicyContext()
      return
    }

    if (!appNamesMatch(candidate?.appName, activeSession.controlledApp)) {
      throw new Error(`desktop_click_target rejected cross-app fallback: candidate "${candidate?.appName ?? 'unknown'}" does not match controlled app "${activeSession.controlledApp}".`)
    }

    const currentForeground = await runtime.executor.getForegroundContext()
    const wasAlreadyInFront = await sessionCtrl.ensureControlledAppInForeground({
      currentForeground,
      chromeSessionManager: runtime.chromeSessionManager,
      activateApp: async (appName) => {
        await runtime.executor.focusApp({ app: appName }, executorOptions)
      },
    })
    fallbackForegroundApp = activeSession.controlledApp
    if (!wasAlreadyInFront) {
      await sleep(200)
    }
    await assertForegroundPolicyContext()
    sessionCtrl.touch()
  }

  try {
    const bridgeConnected = runtime.browserDomBridge?.getStatus().connected ?? false
    const routeDecision = candidate
      ? decideBrowserAction(candidate, bridgeConnected, button, clickCount)
      : { route: 'os_input' as const, reason: 'candidate not found' }

    const schedulingDecision = decideDesktopExecutionMode({
      action: { kind: 'desktop_click_target', input },
      browserSurface: runtime.stateManager.getState().browserSurfaceAvailability,
      browserDomRoute: routeDecision.route === 'browser_dom',
    })
    if (routeDecision.route === 'browser_dom') {
      executionMode = schedulingDecision.executionMode
      executionModeReason = schedulingDecision.executionReason
    }

    executionRoute = routeDecision.route
    routeReason = routeDecision.reason

    if (routeDecision.route === 'browser_dom' && routeDecision.selector) {
      const requiredActions = routeDecision.bridgeMethod === 'checkCheckbox'
        ? ['checkCheckbox']
        : ['getClickTarget', 'clickAt']

      if (!isBrowserDomActionSupported(runtime.browserDomBridge, ...requiredActions)) {
        executionRoute = 'os_input'
        routeReason = `browser-dom extension transport does not support ${requiredActions.join(' + ')}`
        routeNote = `browser-dom ${routeDecision.bridgeMethod ?? 'click'} is unavailable on the connected extension transport (${getUnsupportedBrowserDomActions(runtime.browserDomBridge, ...requiredActions).join(', ')} unsupported), fell back to OS input`
        executionMode = 'foreground'
        executionModeReason = 'browser_dom is unavailable, so native input fallback needs foreground access'
        await ensureForegroundForOsInput()
        routeNote = routeNote
          ? `${routeNote}; focused ${fallbackForegroundApp ?? 'target app'} before OS input fallback`
          : `focused ${fallbackForegroundApp ?? 'target app'} before OS input fallback`
        osInputResult = await executeOsClick()
      }
      else {
        const frameIds = routeDecision.frameId !== undefined ? [routeDecision.frameId] : undefined
        await assertBrowserTabPolicyContext()
        try {
          if (routeDecision.bridgeMethod === 'checkCheckbox') {
            await runtime.browserDomBridge.checkCheckbox({
              selector: routeDecision.selector,
              tabId: policyOptions.browserDomTabId,
              frameIds,
            })
          }
          else {
            await runtime.browserDomBridge.clickSelector({
              selector: routeDecision.selector,
              tabId: policyOptions.browserDomTabId,
              frameIds,
            })
          }
        }
        catch (browserError) {
          executionRoute = 'os_input'
          routeNote = `browser-dom ${routeDecision.bridgeMethod ?? 'click'} failed (${errorMessageFrom(browserError) ?? 'unknown error'}), fell back to OS input`
          executionMode = 'foreground'
          executionModeReason = 'browser_dom failed, so native input fallback needs foreground access'
          await ensureForegroundForOsInput()
          routeNote = `${routeNote}; focused ${fallbackForegroundApp ?? 'target app'} before OS input fallback`
          osInputResult = await executeOsClick()
        }
      }
    }
    else {
      executionMode = schedulingDecision.executionMode
      executionModeReason = schedulingDecision.executionReason
      await ensureForegroundForOsInput()
      osInputResult = await executeOsClick()
    }

    const completedIntent = {
      ...intent,
      phase: 'completed' as const,
      executionResult: routeNote ? 'fallback' as const : 'success' as const,
      executionRoute: `${executionRoute} (${routeReason})`,
    }
    runtime.stateManager.updatePointerIntent(completedIntent, candidateId)

    const candidateDesc = candidate ? `${candidate.source} ${candidate.role} "${candidate.label}"` : candidateId
    const lines = [
      `Clicked: ${candidateDesc}`,
      `  Snap: ${snap.reason}`,
      `  Point: (${snap.snappedPoint.x}, ${snap.snappedPoint.y})`,
      `  Route: ${executionRoute} (${routeReason})`,
      `  Execution mode: ${executionMode} (${executionModeReason})`,
      `  Button: ${button || 'left'}, clicks: ${clickCount ?? 1}`,
    ]

    if (routeNote) {
      lines.push(`  ⚠ ${routeNote}`)
    }

    if (snap.reason.includes('stale')) {
      lines.push('  ⚠ WARNING: Target source is stale. Consider calling computer_observe again.')
    }

    return {
      summary: lines.join('\n'),
      backendResult: {
        candidateId,
        snapshotId: snapshot.snapshotId,
        snap,
        candidate,
        executionRoute,
        routeReason,
        executionMode,
        executionModeReason,
        routeNote: routeNote || undefined,
        osInputResult,
      },
    }
  }
  catch (error) {
    const failedIntent = {
      ...intent,
      phase: 'completed' as const,
      executionResult: 'error' as const,
      executionRoute: `${executionRoute} (${routeReason})`,
    }
    runtime.stateManager.updatePointerIntent(failedIntent)
    throw error
  }
}

async function refreshBoundGroundingTarget(
  runtime: ComputerUseServerRuntime,
  candidateLabel: string,
  prepared: DesktopTargetCandidate,
): Promise<{ snapshot: DesktopGroundingSnapshot, candidate: DesktopTargetCandidate }> {
  let cdpBridge: CdpBridge | undefined
  try {
    const cdpStatus = runtime.cdpBridgeManager.getStatus()
    if (cdpStatus.connected) {
      cdpBridge = await runtime.cdpBridgeManager.ensureBridge(cdpStatus.cdpUrl)
    }
    else {
      const chromeSession = runtime.chromeSessionManager.getSessionInfo()
      if (chromeSession?.cdpUrl)
        cdpBridge = await runtime.cdpBridgeManager.ensureBridge(chromeSession.cdpUrl)
    }
  }
  catch {
    // Keep the same AX-only fallback used by computer_observe when CDP is unavailable.
  }
  const snapshot = await captureDesktopGrounding({
    config: runtime.config,
    executor: runtime.executor,
    input: {},
    extensionBridge: runtime.browserDomBridge,
    cdpBridge,
  })
  const matches = snapshot.targetCandidates.filter(item => item.label.trim() === candidateLabel
    && item.source === prepared.source
    && appNamesMatch(item.appName, prepared.appName)
    && item.role === prepared.role
    && (prepared.selector === undefined || item.selector === prepared.selector)
    && boundsIoU(item.bounds, prepared.bounds) >= BOUND_REFRESH_MIN_IOU)
  if (matches.length !== 1)
    throw new Error(`The grounded target "${candidateLabel}" moved during approval. Call computer_observe and request approval again.`)
  return { snapshot, candidate: matches[0] }
}
