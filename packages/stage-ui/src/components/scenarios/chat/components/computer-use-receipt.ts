import type { ChatSlicesToolCall, ChatSlicesToolCallResult } from '../../../../types/chat'

import { array, boolean, literal, object, optional, parseJson, picklist, pipe, regex, safeParse, string } from 'valibot'

const identifier = pipe(string(), regex(/\S/))
const check = picklist(['foreground_app', 'window_title', 'screenshot_ready'])
const windowState = picklist(['matched', 'not_matched'])
const checkArgs = pipe(string(), parseJson(), object({ check, executionId: optional(identifier) }))
// xsAI serializes a non-image Host result as one JSON envelope. Text inside content and image parts is not a receipt.
const envelope = pipe(string(), parseJson(), object({
  dispatchOutcome: picklist(['response_received', 'outcome_unknown', 'failed_before_dispatch']),
  isError: optional(boolean()),
  content: optional(array(object({ type: string() }))),
  structuredContent: optional(object({
    status: string(),
    doNotReplay: optional(boolean()),
    pendingActionId: optional(identifier),
    modelDecision: optional(object({ kind: literal('model_decision'), toolName: string() })),
    authorization: optional(object({ kind: literal('authorization'), source: picklist(['host', 'policy']), status: picklist(['not_required', 'granted', 'pending', 'denied']) })),
    execution: optional(object({
      kind: literal('execution'),
      executionId: identifier,
      status: string(),
      dispatch: string(),
      doNotReplay: boolean(),
    })),
    backendResult: optional(object({
      performed: optional(boolean()),
      timedOut: optional(boolean()),
      postActionCapture: optional(object({ doNotReplay: optional(boolean()) })),
    })),
    check: optional(check),
    windowState: optional(windowState),
    evidenceScope: optional(string()),
    businessVerification: optional(object({
      kind: literal('business_verification'),
      status: string(),
      executionId: optional(identifier),
      evidenceScope: optional(string()),
      check: optional(check),
      windowState: optional(windowState),
    })),
  })),
}))

type ReceiptLabel = 'unknown' | 'cancelled' | 'rejected' | 'denied' | 'pending' | 'authorized' | 'delivered' | 'observed' | 'matched' | 'mismatch' | 'png' | 'invalid-png'

/**
 * History has no trusted issuer. Attribute results to the tool and never infer task completion from the payload.
 * A generic rerun replaces the stored evidence, even for a read-only observation. A new check needs its own call.
 */
export function readComputerUseReceipt(call: ChatSlicesToolCall['toolCall'], result?: ChatSlicesToolCallResult) {
  if (call.toolName !== 'computer_act' && call.toolName !== 'computer_verify' && call.toolName !== 'computer_observe')
    return undefined
  return { label: result && receiptLabel(call, result), canRerun: false }
}

function receiptLabel(call: ChatSlicesToolCall['toolCall'], result: ChatSlicesToolCallResult): ReceiptLabel {
  const { toolName, toolCallId } = call
  if (typeof toolCallId !== 'string' || !toolCallId.trim() || result.id !== toolCallId)
    return 'unknown'

  // Observation captures contain image parts, not application checks.
  if (toolName === 'computer_observe' && Array.isArray(result.result) && !result.isError)
    return result.result.some(part => part?.type === 'image_url') ? 'observed' : 'unknown'

  const parsed = safeParse(envelope, result.result)
  if (!parsed.success)
    return 'unknown'
  const { dispatchOutcome, structuredContent: data, isError } = parsed.output
  if (dispatchOutcome === 'outcome_unknown' || data?.doNotReplay || data?.execution?.doNotReplay || data?.backendResult?.postActionCapture?.doNotReplay)
    return 'unknown'
  if (dispatchOutcome === 'failed_before_dispatch') {
    return toolName === 'computer_act' && isError && data?.status === 'cancelled' && data.pendingActionId
      && !data.execution && !data.authorization && !data.businessVerification && !data.backendResult && !data.modelDecision
      ? 'cancelled'
      : 'unknown'
  }
  if (toolName === 'computer_observe') {
    return !isError && !result.isError && !data && parsed.output.content?.some(part => part.type === 'text')
      ? 'observed'
      : 'unknown'
  }
  if (!data)
    return 'unknown'

  const { authorization, execution, businessVerification: verification } = data
  if (toolName === 'computer_act' && data.status === 'rejected' && data.pendingActionId
    && !authorization && !execution && !verification && !data.modelDecision && !data.backendResult) {
    return 'rejected'
  }
  if (toolName === 'computer_act' && data.modelDecision?.toolName === toolName && execution?.status === 'not_started' && execution.dispatch === 'not_started') {
    if (authorization?.status === 'denied' && data.status === 'denied')
      return 'denied'
    if (authorization?.status === 'pending' && data.status === 'approval_required')
      return 'pending'
  }
  if (result.isError || isError || !verification)
    return 'unknown'

  if (toolName === 'computer_verify') {
    const args = safeParse(checkArgs, call.args)
    if (!args.success || args.output.check !== verification.check || args.output.executionId !== verification.executionId
      || verification.status !== 'unknown' || verification.evidenceScope !== 'window_state' || !verification.windowState
      || data.evidenceScope !== 'window_state' || data.windowState !== verification.windowState
      || data.check !== verification.check || data.status !== `window_state_${verification.windowState}`) {
      return 'unknown'
    }

    const matched = verification.windowState === 'matched'
    if (verification.check === 'screenshot_ready')
      return matched ? 'png' : 'invalid-png'
    return matched ? 'matched' : 'mismatch'
  }

  if (data.modelDecision?.toolName !== toolName || data.status !== 'executed' || execution?.status !== 'delivered'
    || execution.dispatch !== 'accepted' || data.backendResult?.performed === false || data.backendResult?.timedOut
    || verification.status !== 'not_run' || verification.executionId !== execution.executionId) {
    return 'unknown'
  }
  if (authorization?.status === 'granted')
    return 'authorized'
  if (authorization?.status === 'not_required')
    return 'delivered'
  return 'unknown'
}
