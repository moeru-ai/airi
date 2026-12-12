import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { BrowserWindow, WebContents } from 'electron'

import type { ApprovalPrompt } from '../../../../shared/eventa/terminal-approval'
import type { PendingActionManager } from './action-manager'
import type { InvocationAttribution } from './attribution'

import { defineInvokeHandler } from '@moeru/eventa'
import { chatRequestSchema } from '@proj-airi/stage-shared/chat-request'

import * as v from 'valibot'

import { approvalGrantModeSchema, chatRequestCancel, chatRequestFinish, chatRequestRegister, sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview, turboLaneSchema } from '../../../../shared/eventa/terminal-approval'
import { requireMainFrameSender } from '../../../libs/electron/window-context'
import { readAutoScope } from './auto-policy'
import { ChatSurfaces } from './chat-surfaces'
import { ConsentPreviews } from './consent-previews'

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
  const surfaces = new ChatSurfaces(sources)
  const previews = new ConsentPreviews()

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
  const runtimeOf = (options: Parameters<typeof requireMainFrameSender>[0]) => surfaces.runtimeFor(requireMainFrameSender(options))

  defineInvokeHandler(context, sessionApprovalGrantPreview, async (input, options) => {
    const runtime = runtimeOf(options)
    if (!runtime)
      return false
    const { sessionId, lane, mode } = v.parse(sessionGrantPreviewSchema, input)
    const scope = await readAutoScope(lane, mode, sources)
    if ('unavailableReason' in scope)
      return scope
    const token = previews.freeze(`${runtime.id}:${sessionId}:${lane}`, mode, scope)
    return { token, workspaceRoot: scope.workspaceRoot, appName: scope.frozenAppName }
  })

  defineInvokeHandler(context, sessionApprovalGrantDetails, (input, options) => {
    const runtime = runtimeOf(options)
    if (!runtime)
      return false
    const { sessionId, lane } = v.parse(sessionGrantDetailsSchema, input)
    return actions.grantDetails(lane, sessionId, runtime.id)
  })

  defineInvokeHandler(context, sessionApprovalGrant, async (input, options) => {
    const runtime = runtimeOf(options)
    if (!runtime)
      return false
    const { sessionId, lane, mode, token } = v.parse(sessionGrantSchema, input)
    const key = `${runtime.id}:${sessionId}:${lane}`
    const currentGrant = () => actions.grantMode(lane, sessionId, runtime.id)

    if (mode === 'ask') {
      previews.drop(key)
      actions.setGrant(lane, sessionId, runtime.id, 'ask')
      return 'ask'
    }
    if (currentGrant() === mode)
      return mode

    // A remembered mode shows no note and brings no token, so its scope comes from now.
    const scope = previews.take(key, mode, token) ?? await readAutoScope(lane, mode, sources)
    if ('unavailableReason' in scope)
      return scope
    if (runtime !== sources.getRuntime())
      return currentGrant()
    actions.setGrant(lane, sessionId, runtime.id, mode, scope)
    return mode
  })
  async function presentComputerUse(request: ComputerUseApprovalRequest, signal?: AbortSignal) {
    const runtime = surfaces.runtime()
    if (!runtime || request.attribution.senderWebContentsId !== runtime.webContents.id)
      return false

    actions.validateRequest(request.requestId, request.attribution, { allowClosed: true })
    const requestSignal = actions.requestSignal(request.requestId, request.attribution)
    const approvalSignal = AbortSignal.any([requestSignal, documentSignal(runtime.webContents), ...(signal ? [signal] : [])])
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

    return approved && !approvalSignal.aborted && runtime.webContents === sources.getRuntime() && !runtime.window.isDestroyed()
  }
  defineInvokeHandler(context, chatRequestFinish, (input, options) => {
    actions.finishRequest(input.requestId, requireMainFrameSender(options).id)
  })
  defineInvokeHandler(context, chatRequestCancel, (input, options) => {
    actions.cancelRequest(input.requestId, requireMainFrameSender(options).id)
  })

  return { presentComputerUse }
}
