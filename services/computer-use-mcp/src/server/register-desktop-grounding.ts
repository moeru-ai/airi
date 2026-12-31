/** Registers the stable desktop observation, action, and verification tools. */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

import type { BusinessVerificationContract } from '../contracts/agent-execution'
import type {
  ActionInvocation,
  ClickActionInput,
  DesktopClickTargetInput,
  FocusAppActionInput,
  OpenAppActionInput,
  PressKeysActionInput,
  ScrollActionInput,
  TypeTextActionInput,
  WaitActionInput,
} from '../types'
import type { ExecuteAction } from './action-executor'
import type { ComputerUseServerRuntime } from './runtime'

import process from 'node:process'

import { createHash } from 'node:crypto'

import { errorMessageFrom } from '@moeru/std'
import { z } from 'zod'

import { attachBusinessVerificationContract } from '../contracts/agent-execution'
import { captureDesktopGrounding, formatGroundingForAgent } from '../desktop-grounding'
import { captureScreenshotWithDeadline, hasPngHeaderAndEndChunk } from '../utils/screenshot'
import { textContent } from './content'
import { registerToolWithDescriptor, requireDescriptor } from './tool-descriptors/register-helper'

interface ComputerActInput {
  action: 'click' | 'type' | 'key' | 'scroll' | 'open' | 'focus' | 'wait'
  targetId?: string
  x?: number
  y?: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
  text?: string
  pressEnter?: boolean
  keys?: string[]
  deltaX?: number
  deltaY?: number
  app?: string
  durationMs?: number
  captureAfter?: boolean
}

interface ComputerVerifyInput {
  check: 'foreground_app' | 'window_title' | 'screenshot_ready'
  expected?: string
  executionId?: string
}

function invalidComputerActResponse(reason: string) {
  return {
    isError: true,
    content: [textContent(`computer_act invalid parameters: ${reason}`)],
    structuredContent: {
      status: 'invalid_params',
      toolName: 'computer_act',
      error: reason,
    },
  }
}

function toComputerAction(input: ComputerActInput): { action: ActionInvocation } | { error: string } {
  switch (input.action) {
    case 'click': {
      if (input.targetId) {
        const targetInput: DesktopClickTargetInput = { candidateId: input.targetId }
        if (input.clickCount !== undefined)
          targetInput.clickCount = input.clickCount
        if (input.button !== undefined)
          targetInput.button = input.button
        return { action: { kind: 'desktop_click_target', input: targetInput } }
      }
      if (input.x === undefined || input.y === undefined)
        return { error: 'click requires x and y, or targetId from computer_observe.' }
      const clickInput: ClickActionInput = { x: input.x, y: input.y }
      if (input.button !== undefined)
        clickInput.button = input.button
      if (input.clickCount !== undefined)
        clickInput.clickCount = input.clickCount
      if (input.captureAfter !== undefined)
        clickInput.captureAfter = input.captureAfter
      return { action: { kind: 'click', input: clickInput } }
    }
    case 'type': {
      if (!input.text)
        return { error: 'type requires a non-empty text value.' }
      const typeInput: TypeTextActionInput = { text: input.text }
      if (input.x !== undefined)
        typeInput.x = input.x
      if (input.y !== undefined)
        typeInput.y = input.y
      if (input.pressEnter !== undefined)
        typeInput.pressEnter = input.pressEnter
      if (input.captureAfter !== undefined)
        typeInput.captureAfter = input.captureAfter
      return { action: { kind: 'type_text', input: typeInput } }
    }
    case 'key': {
      if (!input.keys || input.keys.length === 0)
        return { error: 'key requires at least one key in keys.' }
      const keyInput: PressKeysActionInput = { keys: input.keys }
      if (input.captureAfter !== undefined)
        keyInput.captureAfter = input.captureAfter
      return { action: { kind: 'press_keys', input: keyInput } }
    }
    case 'scroll': {
      if (input.targetId !== undefined || input.button !== undefined || input.clickCount !== undefined)
        return { error: 'scroll only accepts deltaY (and optional deltaX). Do not pass targetId, button, clickCount, x, or y. To switch apps first, call action="focus" with app.' }
      if (input.deltaX === undefined && input.deltaY === undefined)
        return { error: 'scroll requires deltaX or deltaY.' }
      const scrollInput: ScrollActionInput = { deltaY: input.deltaY ?? 0 }
      if (input.x !== undefined)
        scrollInput.x = input.x
      if (input.y !== undefined)
        scrollInput.y = input.y
      if (input.deltaX !== undefined)
        scrollInput.deltaX = input.deltaX
      if (input.captureAfter !== undefined)
        scrollInput.captureAfter = input.captureAfter
      return { action: { kind: 'scroll', input: scrollInput } }
    }
    case 'open': {
      if (!input.app)
        return { error: 'open requires an app name.' }
      const openInput: OpenAppActionInput = { app: input.app }
      return { action: { kind: 'open_app', input: openInput } }
    }
    case 'focus': {
      if (!input.app)
        return { error: 'focus requires an app name.' }
      const focusInput: FocusAppActionInput = { app: input.app }
      return { action: { kind: 'focus_app', input: focusInput } }
    }
    case 'wait': {
      if (input.durationMs === undefined)
        return { error: 'wait requires durationMs.' }
      const waitInput: WaitActionInput = { durationMs: input.durationMs }
      if (input.captureAfter !== undefined)
        waitInput.captureAfter = input.captureAfter
      return { action: { kind: 'wait', input: waitInput } }
    }
  }
}

function invalidComputerVerifyResponse(reason: string) {
  return {
    isError: true,
    content: [textContent(`computer_verify invalid parameters: ${reason}`)],
    structuredContent: {
      status: 'invalid_params',
      toolName: 'computer_verify',
      error: reason,
    },
  }
}

function matchesExpected(observed: string, expected: string) {
  return observed.trim().toLocaleLowerCase() === expected.trim().toLocaleLowerCase()
}

type ExecutionLink = NonNullable<BusinessVerificationContract['executionLink']>

function executionLinkFor(session: ComputerUseServerRuntime['session'], executionId?: string): ExecutionLink {
  if (!executionId)
    return 'absent'
  return session.hasExecutionRecord(executionId) ? 'record_found' : 'caller_supplied'
}

function executionLinkText(link: ExecutionLink) {
  if (link === 'record_found')
    return 'The execution id exists in this session trace. That link does not prove that this observation is the post-state of that action.'
  if (link === 'caller_supplied')
    return 'The caller supplied an execution id. This session trace has no matching execution record.'
  return 'No execution id was supplied.'
}

function windowCheckText(check: ComputerVerifyInput['check'], matched: boolean) {
  if (check === 'foreground_app') {
    return {
      proves: matched
        ? 'The foreground application name matches the expected name.'
        : 'The foreground application name does not match the expected name.',
      doesNotProve: 'This check does not prove that a task inside the application is complete.',
    }
  }
  if (check === 'window_title') {
    return {
      proves: matched
        ? 'The foreground window title matches the expected title.'
        : 'The foreground window title does not match the expected title.',
      doesNotProve: 'This check does not prove that the application state or a saved file matches the task.',
    }
  }
  return {
    proves: matched
      ? 'The screenshot request returned the expected PNG header and final chunk.'
      : 'The capture failed the PNG marker and size checks.',
    doesNotProve: 'Frame freshness, image decoding, and the effect of an earlier action remain unverified.',
  }
}

function windowStateResult(input: {
  check: ComputerVerifyInput['check']
  expected?: string
  observed: unknown
  matched: boolean
  executionId?: string
  executionLink: ExecutionLink
  evidenceRef?: string
}) {
  const copy = windowCheckText(input.check, input.matched)
  const linkText = executionLinkText(input.executionLink)
  const evidence = {
    check: input.check,
    expected: input.expected,
    observed: input.observed,
    evidenceScope: 'window_state',
    windowState: input.matched ? 'matched' : 'not_matched',
    executionLink: input.executionLink,
    proves: copy.proves,
    doesNotProve: `${copy.doesNotProve} ${linkText}`,
  } as const
  return attachBusinessVerificationContract({
    content: [textContent(`computer_verify: ${evidence.proves} ${evidence.doesNotProve}`)],
    structuredContent: {
      status: input.matched ? 'window_state_matched' : 'window_state_not_matched',
      ...evidence,
    },
  }, {
    ...evidence,
    kind: 'business_verification',
    executionId: input.executionId,
    status: 'unknown',
    evidenceRef: input.evidenceRef,
    reason: `${copy.proves} ${copy.doesNotProve}`,
  })
}

/**
 * Register desktop grounding MCP tools on the server.
 *
 * Uses the unified runtime for executor, bridges, and state management.
 * Grounding state (snapshot, pointer intent, clicked candidate) flows
 * through `runtime.stateManager` so it's visible to `desktop_get_state`,
 * the overlay, and strategy rules.
 */
export function registerDesktopGroundingTools(params: {
  server: McpServer
  runtime: ComputerUseServerRuntime
  executeAction: ExecuteAction
}) {
  const { server, runtime, executeAction } = params
  const isWayland = runtime.config.executor === 'auv-wayland'
  const desktopBackend = runtime.executor.describe()
  const desktopDescription = `MCP Desktop backend: ${desktopBackend.kind}. ${desktopBackend.notes.join(' ')}`
  let lastObservationDigest: string | undefined

  // -----------------------------------------------------------------------
  // computer_observe
  // -----------------------------------------------------------------------

  const observeHandler = async (
    {
      includeChrome,
      includeScreenshot,
      deltaOnly,
      maxTargets,
    }: {
      includeChrome?: boolean
      includeScreenshot?: boolean
      deltaOnly?: boolean
      maxTargets?: number
    },
    { signal }: { signal: AbortSignal },
  ) => {
    try {
      const requestSignal = isWayland ? signal : undefined
      requestSignal?.throwIfAborted()
      // The managed browser can start before its DevTools endpoint is ready.
      // Retry the recorded endpoint without starting Chrome from observation.
      let cdpBridge: import('../browser-dom/cdp-bridge').CdpBridge | undefined
      if (includeChrome !== false) {
        try {
          const cdpStatus = runtime.cdpBridgeManager.getStatus()
          const cdpUrl = cdpStatus.connected ? cdpStatus.cdpUrl : runtime.chromeSessionManager.getSessionInfo()?.cdpUrl
          if (cdpUrl)
            cdpBridge = await runtime.cdpBridgeManager.ensureBridge(cdpUrl)
        }
        catch {
          // Observation can continue without CDP data.
        }
      }

      const snapshot = await captureDesktopGrounding({
        config: runtime.config,
        executor: runtime.executor,
        input: { includeChrome, deltaOnly },
        extensionBridge: isWayland ? undefined : runtime.browserDomBridge,
        cdpBridge,
        signal: requestSignal,
      })
      requestSignal?.throwIfAborted()

      // Update RunState — grounding snapshot
      runtime.stateManager.updateGroundingSnapshot(snapshot)

      // Also update screenshot state so desktop_get_state and other
      // tools can see the latest screenshot from this observation
      const hasPixels = !snapshot.screenshot.placeholder && Boolean(snapshot.screenshot.dataBase64)
      if (hasPixels) {
        runtime.session.setLastScreenshot(snapshot.screenshot)
        runtime.stateManager.updateLastScreenshot({
          path: snapshot.screenshot.path || '',
          width: snapshot.screenshot.width,
          height: snapshot.screenshot.height,
          capturedAt: snapshot.screenshot.capturedAt,
          placeholder: false,
          sourceHostName: snapshot.screenshot.sourceHostName,
          sourceDisplayId: snapshot.screenshot.sourceDisplayId,
          sourceWindowId: snapshot.screenshot.sourceWindowId,
          sourceSessionTag: snapshot.screenshot.sourceSessionTag,
          executionTargetMode: snapshot.screenshot.executionTargetMode,
        })
      }

      // Update foreground context from the observation
      if (snapshot.foregroundApp && snapshot.foregroundApp !== 'unknown') {
        const foregroundWindow = snapshot.windows.find(window => window.id === snapshot.screenshot.sourceWindowId)
          ?? snapshot.windows.find(window => window.appName === snapshot.foregroundApp)
        const chromeSession = runtime.chromeSessionManager.getSessionInfo()
        const isAgentOwned = chromeSession
          ? snapshot.foregroundApp === 'Google Chrome'
          : false

        runtime.stateManager.updateForegroundContext({
          available: true,
          appName: snapshot.foregroundApp,
          windowTitle: foregroundWindow?.title,
          windowId: foregroundWindow?.id ?? snapshot.screenshot.sourceWindowId,
          ownerPid: foregroundWindow?.ownerPid,
          windowBounds: foregroundWindow?.bounds,
          platform: process.platform,
          agentOwned: isAgentOwned,
          agentWindowPid: isAgentOwned ? chromeSession?.pid : undefined,
        })
      }

      // Snapshot IDs, capture times, coordinates and pixel noise cannot renew a decision budget.
      const limit = maxTargets !== undefined ? Math.max(4, Math.min(40, Math.floor(maxTargets))) : 40
      const targets = snapshot.targetCandidates.slice(0, limit)
        .filter(({ source }) => source === 'ax' ? !snapshot.staleFlags.ax : !snapshot.staleFlags.chromeSemantic)
        .map(({ source, role, label, focused, enabled }) => JSON.stringify([source, role, label, focused, enabled]))
        .sort()
      const page = snapshot.staleFlags.chromeSemantic ? undefined : snapshot.chromeSemanticSnapshot?.pageTitle
      const digestable = Boolean(targets.length || page || (!snapshot.staleFlags.screenshot && snapshot.foregroundApp !== 'unknown'))
      const observationDigest = digestable
        ? createHash('sha256').update(JSON.stringify([snapshot.foregroundApp, page, targets])).digest('hex')
        : undefined

      const screenshotMeta: Record<string, unknown> = {}
      if (snapshot.screenshot.backend)
        screenshotMeta.screenshotBackend = snapshot.screenshot.backend
      if (snapshot.screenshot.unchanged !== undefined)
        screenshotMeta.screenshotUnchanged = snapshot.screenshot.unchanged
      if (Array.isArray(snapshot.screenshot.dirtyRects))
        screenshotMeta.dirtyRectCount = snapshot.screenshot.dirtyRects.length
      if (snapshot.screenshot.dirtyAreaRatio !== undefined)
        screenshotMeta.dirtyAreaRatio = snapshot.screenshot.dirtyAreaRatio

      if (deltaOnly && observationDigest && observationDigest === lastObservationDigest) {
        return {
          content: [textContent(`computer_observe: unchanged (snapshotId=${snapshot.snapshotId}, foregroundApp=${snapshot.foregroundApp}, targets=${targets.length})`)],
          _meta: { observationDigest, unchanged: true, ...screenshotMeta },
        }
      }
      if (observationDigest)
        lastObservationDigest = observationDigest

      const effectiveSnapshot = limit < snapshot.targetCandidates.length
        ? { ...snapshot, targetCandidates: snapshot.targetCandidates.slice(0, limit) }
        : snapshot
      const text = formatGroundingForAgent(effectiveSnapshot, { windowsUnavailable: isWayland })

      const content: Array<{ type: 'text', text: string } | { type: 'image', data: string, mimeType: 'image/png' }> = [
        { type: 'text', text },
      ]

      const wantsScreenshot = includeScreenshot ?? (process.env.COMPUTER_USE_TEXT_ONLY_OBSERVE !== '1')
      if (hasPixels && wantsScreenshot) {
        content.push({
          type: 'image',
          data: snapshot.screenshot.dataBase64,
          mimeType: 'image/png',
        })
      }

      if (!observationDigest) {
        return Object.keys(screenshotMeta).length > 0
          ? { content, _meta: screenshotMeta }
          : { content }
      }
      return { content, _meta: { observationDigest, ...screenshotMeta } }
    }
    catch (error) {
      const message = errorMessageFrom(error) ?? String(error)
      return {
        content: [textContent(`computer_observe failed: ${message}`)],
        isError: true,
      }
    }
  }

  registerToolWithDescriptor(server, {
    descriptor: requireDescriptor('computer_observe'),
    description: `${requireDescriptor('computer_observe').summary} ${desktopDescription}`,
    schema: {
      includeChrome: z.boolean().optional().describe('Whether to include Chrome semantic data. Default: best-effort when browser surfaces are available.'),
      includeScreenshot: z.boolean().optional().describe('Whether to attach PNG screenshot pixels. Set false for text-only local models.'),
      deltaOnly: z.boolean().optional().describe('When true and observationDigest matches the prior observation, return a 1-line unchanged summary without screenshot pixels.'),
      maxTargets: z.number().int().min(4).max(40).optional().describe('Maximum grounded target candidates to include (4-40).'),
    },
    handler: observeHandler,
  })

  if (!isWayland) {
    registerToolWithDescriptor(server, {
      descriptor: requireDescriptor('computer_act'),
      description: `${requireDescriptor('computer_act').summary} ${desktopDescription}`,
      schema: {
        action: z.enum(['click', 'type', 'key', 'scroll', 'open', 'focus', 'wait']).describe('Single desktop action to perform.'),
        targetId: z.string().optional().describe('ONLY for action="click" using an id (e.g. "t_0") from computer_observe.'),
        x: z.number().optional().describe('ONLY for raw click without targetId. NEVER pass for scroll, key, focus, or type.'),
        y: z.number().optional().describe('ONLY for raw click without targetId. NEVER pass for scroll, key, focus, or type.'),
        button: z.enum(['left', 'right', 'middle']).optional().describe('ONLY for action="click": left, right, or middle.'),
        clickCount: z.number().int().min(1).max(3).optional().describe('ONLY for action="click": 1 to 3.'),
        text: z.string().optional().describe('Text for the type action.'),
        pressEnter: z.boolean().optional().describe('Press Enter after typing.'),
        keys: z.array(z.string()).optional().describe('Key chord for the key action.'),
        deltaX: z.number().optional().describe('Horizontal scroll delta.'),
        deltaY: z.number().optional().describe('Vertical scroll amount for action="scroll" (omit x/y/targetId/button).'),
        app: z.string().optional().describe('App name (e.g. "Notepad.exe") for action="focus" or "open".'),
        durationMs: z.number().int().min(0).max(30_000).optional().describe('Wait duration in milliseconds.'),
        captureAfter: z.boolean().optional().describe('Whether to return a fresh screenshot after the action.'),
      },
      handler: async (input: ComputerActInput, { signal }) => {
        const resolved = toComputerAction(input)
        if ('error' in resolved)
          return invalidComputerActResponse(resolved.error)
        return await executeAction(resolved.action, 'computer_act', { executionSignal: signal })
      },
    })
  }

  registerToolWithDescriptor(server, {
    descriptor: requireDescriptor('computer_verify'),
    schema: {
      check: isWayland
        ? z.literal('screenshot_ready').describe('Request a screenshot and check its PNG header, final chunk, and dimensions.')
        : z.enum(['foreground_app', 'window_title', 'screenshot_ready']).describe('Check the foreground application, window title, or PNG returned for a screenshot request.'),
      expected: z.string().min(1).optional().describe('Expected application name or window title. Required for foreground_app and window_title.'),
      executionId: z.string().min(1).optional().describe('Caller-supplied execution id. The result says whether this session trace contains that id. A match does not prove that the new observation is the post-state of that action.'),
    },
    handler: async (input: ComputerVerifyInput, { signal }) => {
      const { check, executionId, expected } = input
      const executionLink = executionLinkFor(runtime.session, executionId)
      try {
        if (check === 'screenshot_ready') {
          // Action preflight must retain the observation that supplied pixels to the agent.
          const screenshot = await captureScreenshotWithDeadline(runtime.executor, {
            label: 'computer_verify',
            preserveRunnerTaint: true,
          }, runtime.config, signal)
          signal.throwIfAborted()
          const matched = hasPngHeaderAndEndChunk(screenshot)
          return windowStateResult({
            check,
            observed: {
              placeholder: screenshot.placeholder === true,
              capturedAt: screenshot.capturedAt,
              width: screenshot.width,
              height: screenshot.height,
            },
            matched,
            executionId,
            executionLink,
            evidenceRef: matched ? screenshot.path : undefined,
          })
        }

        if (!expected?.trim())
          return invalidComputerVerifyResponse(`${check} requires expected.`)

        const context = await runtime.executor.getForegroundContext()
        runtime.stateManager.updateForegroundContext(context)
        const observed = check === 'foreground_app' ? context.appName : context.windowTitle
        if (!context.available || !observed?.trim())
          throw new Error(context.unavailableReason ?? 'The requested foreground value is unavailable.')

        return windowStateResult({
          check,
          expected,
          observed,
          matched: matchesExpected(observed, expected),
          executionId,
          executionLink,
        })
      }
      catch (error) {
        const message = errorMessageFrom(error) ?? 'The window-state check failed.'
        return attachBusinessVerificationContract({
          isError: true,
          content: [textContent(`computer_verify failed: ${message}`)],
          structuredContent: {
            status: 'error',
            check,
            error: message,
            evidenceScope: 'window_state',
            executionLink,
          },
        }, {
          kind: 'business_verification',
          executionId,
          status: 'unknown',
          check,
          expected,
          evidenceScope: 'window_state',
          executionLink,
          doesNotProve: 'This failure does not prove that an earlier action never ran.',
          reason: message,
        })
      }
    },
  })
}
