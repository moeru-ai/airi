import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { WebContents } from 'electron'

import type { ApprovalGrantMode, ApprovalPrompt, AutoGrantUnavailableReason, TurboLane } from '../../../../shared/eventa/terminal-approval'
import type { PendingActionManager } from './action-manager'
import type { InvocationAttribution } from './attribution'

import { randomUUID } from 'node:crypto'

import { defineInvokeHandler } from '@moeru/eventa'
import { chatRequestSchema } from '@proj-airi/stage-shared/chat-request'
import { BrowserWindow } from 'electron'

import * as v from 'valibot'

import { approvalGrantModeSchema, chatRequestCancel, chatRequestFinish, chatRequestRegister, sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview, turboLaneSchema } from '../../../../shared/eventa/terminal-approval'
import { requireMainFrameSender } from '../../../libs/electron/window-context'
import { isAutoGrantForegroundDenied } from './auto-policy'

const sessionGrantSchema = v.strictObject({
  sessionId: chatRequestSchema.entries.sessionId,
  lane: turboLaneSchema,
  mode: approvalGrantModeSchema,
  token: v.optional(v.string()),
})
const sessionGrantPreviewSchema = v.strictObject({
  sessionId: chatRequestSchema.entries.sessionId,
  lane: turboLaneSchema,
  mode: v.picklist(['auto', 'full']),
})
const sessionGrantDetailsSchema = v.strictObject({
  sessionId: chatRequestSchema.entries.sessionId,
  lane: turboLaneSchema,
})

interface GrantScope {
  workspaceRoot?: string
  frozenAppName?: string
}

export interface ComputerUseApprovalRequest {
  actionId: string
  requestId: string
  attribution: InvocationAttribution
  serverName: string
  toolName: string
  summary: string
}

/** Captures normal pre-provider submissions from the Main-designated Runtime. Closing a source invalidates only its waiting actions. */
export function setupChatRequests(context: ReturnType<typeof createContext>['context'], actions: PendingActionManager, sources: {
  getRuntime: () => WebContents | undefined
  isChatWindow: (window: BrowserWindow) => boolean
  presentConfirmation: (request: ApprovalPrompt, signal?: AbortSignal) => Promise<boolean>
  readCommandWorkspace?: () => Promise<string | undefined>
  readForegroundApp?: () => Promise<{ appName: string, windowTitle?: string } | undefined>
}) {
  const documents = new WeakMap<WebContents, AbortController>()
  /** The scope that the latest consent of each Runtime, session, and lane showed, with the token that names it. */
  const previews = new Map<string, { token: string, mode: Exclude<ApprovalGrantMode, 'ask'>, scope: GrantScope }>()

  function documentSignal(sender: WebContents) {
    const observed = documents.get(sender)
    if (observed)
      return observed.signal
    const document = new AbortController()
    const senderId = sender.id
    documents.set(sender, document)
    const invalidate = () => {
      documents.get(sender)?.abort()
      documents.set(sender, new AbortController())
      actions.cancelBySender(senderId)
    }
    sender.once('destroyed', invalidate)
    sender.on('render-process-gone', invalidate)
    sender.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument)
        invalidate()
    })
    return document.signal
  }

  defineInvokeHandler(context, chatRequestRegister, (input, options) => {
    const sender = requireMainFrameSender(options)
    if (sender !== sources.getRuntime())
      return {}
    documentSignal(sender)
    return { requestId: actions.registerRequest(input, sender.id).id }
  })
  /** The Runtime that a chat window changes grants for. Other senders cannot read or change grants. */
  function chatRuntime(options: Parameters<typeof requireMainFrameSender>[0]) {
    const window = BrowserWindow.fromWebContents(requireMainFrameSender(options))
    const runtime = sources.getRuntime()
    if (!runtime || runtime.isDestroyed() || !window || !sources.isChatWindow(window))
      return undefined
    return runtime
  }

  /** The workspace of Command Auto, or the foreground app of Computer Use Auto. Full has no scope. */
  async function readScope(lane: TurboLane, mode: Exclude<ApprovalGrantMode, 'ask'>): Promise<GrantScope | { unavailableReason: AutoGrantUnavailableReason }> {
    if (mode === 'auto' && lane === 'terminal') {
      const workspaceRoot = await sources.readCommandWorkspace?.()
      return workspaceRoot ? { workspaceRoot } : { unavailableReason: 'workspace_unavailable' }
    }
    if (mode === 'auto' && lane === 'computer_use') {
      const foreground = await sources.readForegroundApp?.()
      const appName = foreground?.appName.trim() ?? ''
      if (!appName)
        return { unavailableReason: 'foreground_unavailable' }
      if (isAutoGrantForegroundDenied(appName, foreground?.windowTitle))
        return { unavailableReason: 'foreground_denied' }
      return { frozenAppName: appName }
    }
    return {}
  }

  defineInvokeHandler(context, sessionApprovalGrantPreview, async (input, options) => {
    const runtime = chatRuntime(options)
    if (!runtime)
      return false
    const { sessionId, lane, mode } = v.parse(sessionGrantPreviewSchema, input)
    const scope = await readScope(lane, mode)
    if ('unavailableReason' in scope)
      return scope
    const token = randomUUID()
    previews.set(`${runtime.id}:${sessionId}:${lane}`, { token, mode, scope })
    return {
      token,
      ...(scope.workspaceRoot ? { workspaceRoot: scope.workspaceRoot } : {}),
      ...(scope.frozenAppName ? { appName: scope.frozenAppName } : {}),
    }
  })

  defineInvokeHandler(context, sessionApprovalGrantDetails, (input, options) => {
    const runtime = chatRuntime(options)
    if (!runtime)
      return false
    const { sessionId, lane } = v.parse(sessionGrantDetailsSchema, input)
    const { frozenAppName, ...details } = actions.grantDetails(lane, sessionId, runtime.id)
    return { ...details, ...(frozenAppName ? { appName: frozenAppName } : {}) }
  })

  defineInvokeHandler(context, sessionApprovalGrant, async (input, options) => {
    const runtime = chatRuntime(options)
    if (!runtime)
      return false
    const { sessionId, lane, mode, token } = v.parse(sessionGrantSchema, input)
    const key = `${runtime.id}:${sessionId}:${lane}`
    const currentGrant = () => actions.grantMode(lane, sessionId, runtime.id)

    if (mode === 'ask') {
      previews.delete(key)
      actions.setGrant(lane, sessionId, runtime.id, 'ask')
      return 'ask'
    }

    if (currentGrant() === mode)
      return mode

    // The token names the consent that the owner agreed to, and the scope that its preview froze. A remembered mode
    // shows no consent and brings no token, so its scope comes from now.
    const preview = previews.get(key)
    const agreed = preview && token !== undefined && preview.token === token && preview.mode === mode ? preview : undefined
    if (agreed)
      previews.delete(key)
    const scope = agreed ? agreed.scope : await readScope(lane, mode)
    if ('unavailableReason' in scope)
      return scope
    if (runtime !== sources.getRuntime())
      return currentGrant()
    actions.setGrant(lane, sessionId, runtime.id, mode, scope)
    return mode
  })
  async function presentComputerUse(request: ComputerUseApprovalRequest, signal?: AbortSignal) {
    const runtime = sources.getRuntime()
    const window = runtime ? BrowserWindow.fromWebContents(runtime) : undefined
    if (!runtime || runtime.isDestroyed() || !window || window.isDestroyed()
      || request.attribution.senderWebContentsId !== runtime.id) {
      return false
    }

    actions.validateRequest(request.requestId, request.attribution, { allowClosed: true })
    const requestSignal = actions.requestSignal(request.requestId, request.attribution)
    const approvalSignal = AbortSignal.any([requestSignal, documentSignal(runtime), ...(signal ? [signal] : [])])
    let approved: boolean
    try {
      approved = await sources.presentConfirmation({
        summary: request.summary,
        sessionId: request.attribution.sessionId,
        turnId: request.attribution.turnId,
        toolCallId: request.attribution.toolCallId,
        serverName: request.serverName,
        toolName: request.toolName,
      }, approvalSignal)
    }
    catch (error) {
      if (approvalSignal.aborted)
        return false
      throw error
    }

    return approved && !approvalSignal.aborted && runtime === sources.getRuntime() && !window.isDestroyed()
  }
  defineInvokeHandler(context, chatRequestFinish, (input, options) => {
    actions.finishRequest(input.requestId, requireMainFrameSender(options).id)
  })
  defineInvokeHandler(context, chatRequestCancel, (input, options) => {
    actions.cancelRequest(input.requestId, requireMainFrameSender(options).id)
  })

  return { presentComputerUse }
}
