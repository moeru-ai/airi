import type { ChatDelivery, ChatRequestInput } from '@proj-airi/stage-shared/chat-request'
import type { TerminalNotice } from '@proj-airi/stage-shared/terminal-approval'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'
import { chatRequestSchema } from '@proj-airi/stage-shared/chat-request'
import { terminalSnapshotSchema } from '@proj-airi/stage-shared/terminal-approval'

import * as v from 'valibot'

export const chatRequestRegister = defineInvokeEventa<{ requestId?: string }, ChatRequestInput>('eventa:invoke:chat-request:register')
export const chatRequestFinish = defineInvokeEventa<boolean, { requestId: string, delivery?: ChatDelivery }>('eventa:invoke:chat-request:finish')
export const chatRequestCancel = defineInvokeEventa<void, { requestId: string }>('eventa:invoke:chat-request:cancel')
export const chatRequestRevokeDelivery = defineInvokeEventa<void, { requestId: string }>('eventa:invoke:chat-request:revoke-delivery')
/** Main sends this only to open chat windows. An empty event revokes all receipts on Runtime exit. */
export const chatDeliveryChanged = defineEventa<ChatDelivery | { requestId?: string }>('eventa:event:chat-request:delivery')
export const turboLaneSchema = v.picklist(['terminal', 'computer_use'])
export type TurboLane = v.InferOutput<typeof turboLaneSchema>
export const approvalGrantModeSchema = v.picklist(['ask', 'auto', 'full'])
export type ApprovalGrantMode = v.InferOutput<typeof approvalGrantModeSchema>
export const autoGrantUnavailableReasonSchema = v.picklist(['workspace_unavailable', 'foreground_unavailable', 'foreground_denied', 'consent_stale'])
export type AutoGrantUnavailableReason = v.InferOutput<typeof autoGrantUnavailableReasonSchema>
export type ApprovalGrantResult = ApprovalGrantMode | { unavailableReason: AutoGrantUnavailableReason } | false
/** `token` names the preview whose scope the owner agreed to. A grant without one reads the scope when it applies. */
export const sessionApprovalGrant = defineInvokeEventa<ApprovalGrantResult, { sessionId: string, lane: TurboLane, mode: ApprovalGrantMode, token?: string }>('eventa:invoke:terminal-approval:session-grant')
/** The scope that a mode shows in its consent: the workspace of Command Auto, or the app of Computer Use Auto. */
export interface ApprovalGrantScope {
  workspaceRoot?: string
  appName?: string
}
export type ApprovalGrantPreview = (ApprovalGrantScope & { token: string }) | { unavailableReason: AutoGrantUnavailableReason } | false
/** Main freezes the scope that the consent shows. The grant that brings back its token keeps that scope. */
export const sessionApprovalGrantPreview = defineInvokeEventa<ApprovalGrantPreview, { sessionId: string, lane: TurboLane, mode: Exclude<ApprovalGrantMode, 'ask'> }>('eventa:invoke:terminal-approval:session-grant-preview')
export interface ApprovalGrantDetails extends ApprovalGrantScope {
  mode: ApprovalGrantMode
  /** When Auto returns to Ask, in milliseconds since the epoch. */
  expiresAt?: number
}
export const sessionApprovalGrantDetails = defineInvokeEventa<ApprovalGrantDetails | false, { sessionId: string, lane: TurboLane }>('eventa:invoke:terminal-approval:session-grant-details')
export const autoApprovalReviewClassSchema = v.picklist(['delete', 'write', 'desktop'])
export type AutoApprovalReviewClass = v.InferOutput<typeof autoApprovalReviewClassSchema>
export const autoApprovalTerminalCardSchema = v.strictObject({
  lane: v.literal('terminal'),
  cwd: v.string(),
  command: v.string(),
  reviewClass: autoApprovalReviewClassSchema,
})
export const autoApprovalComputerCardSchema = v.strictObject({
  lane: v.literal('computer_use'),
  actionKind: v.string(),
  appName: v.string(),
  windowTitle: v.string(),
  reviewClass: v.literal('desktop'),
  targetName: v.string(),
  targetCandidateId: v.string(),
  groundingSnapshotId: v.string(),
  detail: v.string(),
})
export const autoApprovalCardSchema = v.variant('lane', [autoApprovalTerminalCardSchema, autoApprovalComputerCardSchema])
export type AutoApprovalCard = v.InferOutput<typeof autoApprovalCardSchema>
export const autoApprovalReviewStageSchema = v.picklist(['fast', 'thinking'])
export type AutoApprovalReviewStage = v.InferOutput<typeof autoApprovalReviewStageSchema>
export const autoApprovalReviewReasonCodeSchema = v.picklist(['model_allow', 'model_refuse', 'parse_error', 'unavailable'])
export type AutoApprovalReviewReasonCode = v.InferOutput<typeof autoApprovalReviewReasonCodeSchema>
export const autoApprovalReviewRequestSchema = v.strictObject({
  requestId: v.optional(v.string()),
  sessionId: v.string(),
  stage: autoApprovalReviewStageSchema,
  card: autoApprovalCardSchema,
})
export type AutoApprovalReviewRequest = v.InferOutput<typeof autoApprovalReviewRequestSchema>
export const autoApprovalReviewResultSchema = v.strictObject({
  decision: v.picklist(['allow', 'refuse']),
  reasonCode: autoApprovalReviewReasonCodeSchema,
  hasUserTranscript: v.boolean(),
  detail: v.optional(v.string()),
})
export type AutoApprovalReviewResult = v.InferOutput<typeof autoApprovalReviewResultSchema>
export const autoApprovalReview = defineInvokeEventa<AutoApprovalReviewResult, AutoApprovalReviewRequest>('eventa:invoke:terminal-approval:auto-review')
export const terminalOutcomeNotice = defineInvokeEventa<{ status: 'stored' | 'suppressed', sessionId: string, messageId: string }, TerminalNotice>('eventa:invoke:terminal-approval:outcome-notice')

const approvalSubmissionSchema = v.strictObject({ ...chatRequestSchema.entries, senderWebContentsId: v.number() })
const terminalCommandApprovalViewSchema = v.strictObject({
  kind: v.literal('terminal'),
  actionId: v.string(),
  expiresAt: v.number(),
  serverName: v.string(),
  submission: approvalSubmissionSchema,
  snapshot: terminalSnapshotSchema,
})
const confirmationApprovalViewSchema = v.strictObject({
  kind: v.literal('confirmation'),
  actionId: v.string(),
  /** What the action does, as the Computer Use service describes it. */
  summary: v.string(),
  sessionId: v.string(),
  turnId: v.optional(v.string()),
  toolCallId: v.optional(v.string()),
  serverName: v.optional(v.string()),
  toolName: v.optional(v.string()),
})

export const terminalApprovalViewSchema = v.union([terminalCommandApprovalViewSchema, confirmationApprovalViewSchema])
/** One action that waits for the owner. The chat shows it as an approval card under its tool call. */
export type TerminalApprovalView = v.InferOutput<typeof terminalApprovalViewSchema>
export type ConfirmationApprovalView = v.InferOutput<typeof confirmationApprovalViewSchema>
/** How an action that waited for the owner ended. `closed` means that it ended before a decision, for example on expiry. */
export type HostApprovalOutcome = 'approved' | 'rejected' | 'closed'

/** The actions that wait for the owner now. Only chat windows and the Runtime get them. */
export const hostApprovalList = defineInvokeEventa<TerminalApprovalView[]>('eventa:invoke:host-approval:list')
/** The owner decided on a card. Main ignores it when the action no longer waits. `hostApprovalSettled` reports each outcome. */
export const hostApprovalDecide = defineInvokeEventa<void, { actionId: string, approved: boolean }>('eventa:invoke:host-approval:decide')
export const hostApprovalPresented = defineEventa<TerminalApprovalView>('eventa:event:host-approval:presented')
export const hostApprovalSettled = defineEventa<{ actionId: string, outcome: HostApprovalOutcome }>('eventa:event:host-approval:settled')
/** The owner opened the notification of an action, so the chat shows its card. */
export const hostApprovalReveal = defineEventa<{ actionId: string }>('eventa:event:host-approval:reveal')
