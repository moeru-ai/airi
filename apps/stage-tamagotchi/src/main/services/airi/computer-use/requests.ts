import type { InvokeEventa } from '@moeru/eventa'
import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { ChatDelivery } from '@proj-airi/stage-shared/chat-request'
import type { BrowserWindow, WebContents } from 'electron'

import type { ConfirmationApprovalView } from '../../../../shared/eventa/terminal-approval'
import type { PendingActionManager } from './action-manager'
import type { InvocationAttribution } from './attribution'

import { defineInvokeHandler } from '@moeru/eventa'
import { errorMessageFrom } from '@moeru/std'
import { chatDeliverySchema, chatRequestSchema } from '@proj-airi/stage-shared/chat-request'

import * as v from 'valibot'

import { approvalGrantModeSchema, chatDeliveryChanged, chatRequestCancel, chatRequestFinish, chatRequestRegister, chatRequestRevokeDelivery, sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview, turboLaneSchema } from '../../../../shared/eventa/terminal-approval'
import { createWindowBroadcast } from '../../../libs/electron/window-broadcast'
import { requireMainFrameSender } from '../../../libs/electron/window-context'
import { ApprovalGrants } from './approval-grants'
import { ChatSurfaces } from './chat-surfaces'
import { RuntimeDocuments } from './runtime-documents'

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
  presentConfirmation: (view: ConfirmationApprovalView, signal?: AbortSignal) => Promise<boolean>
  readCommandWorkspace?: () => Promise<string | undefined>
  readForegroundApp?: () => Promise<{ appName: string, windowTitle?: string } | undefined>
}) {
  const surfaces = new ChatSurfaces(sources)
  const broadcast = createWindowBroadcast(error => console.warn('Failed to send a desktop receipt:', errorMessageFrom(error)))
  function publish(runtimeId: number, delivery: ChatDelivery | { requestId?: string }) {
    const windows = surfaces.receiptWindows(runtimeId, 'calls' in delivery ? 'deliver' : 'revoke')
    broadcast(windows, chatDeliveryChanged, delivery)
  }
  const documents = new RuntimeDocuments((senderId) => {
    actions.cancelBySender(senderId)
    publish(senderId, {})
  })
  const grants = new ApprovalGrants(actions, sources)

  defineInvokeHandler(context, chatRequestRegister, (input, options) => {
    const sender = requireMainFrameSender(options)
    if (sender !== sources.getRuntime())
      return {}
    documents.signal(sender)
    return { requestId: actions.registerRequest(input, sender.id).id }
  })
  /** Answers a chat window for the Runtime that it works for. Any other sender gets `false`. */
  function answerChatWindow<Res, Req, S extends v.GenericSchema>(event: InvokeEventa<Res | false, Req>, schema: S, answer: (runtime: WebContents, input: v.InferOutput<S>) => Res | false | Promise<Res | false>) {
    defineInvokeHandler(context, event, async (input, options) => {
      const runtime = surfaces.runtimeFor(requireMainFrameSender(options))
      return runtime ? await answer(runtime, v.parse(schema, input)) : false
    })
  }

  answerChatWindow(sessionApprovalGrantPreview, sessionGrantPreviewSchema, (runtime, { sessionId, lane, mode }) => grants.preview(runtime, sessionId, lane, mode))
  answerChatWindow(sessionApprovalGrantDetails, sessionGrantDetailsSchema, (runtime, { sessionId, lane }) => actions.grantDetails(lane, sessionId, runtime.id))
  answerChatWindow(sessionApprovalGrant, sessionGrantSchema, (runtime, { sessionId, lane, mode, token }) => grants.grant(runtime, sessionId, lane, mode, token))

  async function presentComputerUse(request: ComputerUseApprovalRequest, signal?: AbortSignal) {
    const runtime = surfaces.runtime()
    if (!runtime || request.attribution.senderWebContentsId !== runtime.webContents.id)
      return false

    actions.validateRequest(request.requestId, request.attribution, { allowClosed: true })
    const requestSignal = actions.requestSignal(request.requestId, request.attribution)
    const approvalSignal = AbortSignal.any([requestSignal, documents.signal(runtime.webContents), ...(signal ? [signal] : [])])
    let approved: boolean
    try {
      approved = await sources.presentConfirmation({
        kind: 'confirmation',
        actionId: request.actionId,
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
    const sender = requireMainFrameSender(options)
    const parsed = v.safeParse(chatDeliverySchema, input.delivery)
    const delivery = actions.finishRequest(input.requestId, sender.id, parsed.success ? parsed.output : undefined)
    if (!delivery || sender !== sources.getRuntime())
      return false
    publish(sender.id, delivery)
    return true
  })
  defineInvokeHandler(context, chatRequestRevokeDelivery, ({ requestId }, options) => {
    const sender = requireMainFrameSender(options)
    if (sender === sources.getRuntime() && typeof requestId === 'string' && requestId)
      publish(sender.id, { requestId })
  })
  defineInvokeHandler(context, chatRequestCancel, (input, options) => {
    actions.cancelRequest(input.requestId, requireMainFrameSender(options).id)
  })

  return { presentComputerUse }
}
