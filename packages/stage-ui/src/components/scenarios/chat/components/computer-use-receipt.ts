import type { ChatSlicesToolCall, ChatSlicesToolCallResult } from '../../../../types/chat'
import type { ToolCallState } from './tool-call-group'

import { isComputerUseTool } from '@proj-airi/stage-shared/computer-use'
import { array, boolean, literal, object, optional, parseJson, picklist, pipe, regex, safeParse, string } from 'valibot'

import { parseToolImageDescription } from '../../../../stores/ai/chat-llm/tool-images'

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

/** How each receipt counts in its row and in the folded line. A receipt that did not get its work done is a miss. */
const receiptStates = {
  'unknown': 'unknown',
  'pending': 'waiting',
  'rejected': 'error',
  'cancelled': 'error',
  'denied': 'error',
  'not-run': 'error',
  'no-screenshot': 'error',
  'invalid-png': 'error',
  'delivered': 'done',
  'observed': 'done',
  'matched': 'done',
  'mismatch': 'done',
  'png': 'done',
} satisfies Record<string, ToolCallState>

export type ReceiptLabel = keyof typeof receiptStates

/**
 * Reads how a desktop call ended from its recorded result, so a call reads the same in a new reply and after a restart.
 * A result that does not tell whether the action ran is unknown. The owner then looks at the app before it runs again.
 */
export function readComputerUseReceipt(call: ChatSlicesToolCall['toolCall'], result?: ChatSlicesToolCallResult, reply?: {
  streaming?: boolean
  interrupted?: boolean
}) {
  if (!isComputerUseTool(call.toolName))
    return
  const interrupted = !result && reply?.interrupted && !reply.streaming
  let label: ReceiptLabel | undefined
  if (interrupted) {
    label = 'unknown'
  }
  else if (result) {
    label = receiptLabel(call, result)
  }

  return {
    label,
    state: label && receiptStates[label],
    needsManualCheck: call.toolName === 'computer_act' && label === 'unknown' && !reply?.streaming,
  }
}

function receiptLabel(call: ChatSlicesToolCall['toolCall'], result: ChatSlicesToolCallResult): ReceiptLabel {
  const { toolName, toolCallId } = call
  if (typeof toolCallId !== 'string' || !toolCallId.trim() || result.id !== toolCallId)
    return 'unknown'

  // Observation captures contain image parts, not application checks.
  if (toolName === 'computer_observe' && Array.isArray(result.result) && !result.isError) {
    const captured = result.result.some((part) => {
      if (part?.type === 'image_url')
        return true
      const read = part?.type === 'text' && parseToolImageDescription(part.text)
      return read && 'description' in read && read.description.trim().length > 0
    })
    return captured ? 'observed' : 'unknown'
  }

  // An action with a screenshot records its envelope as the text after the image.
  const last = Array.isArray(result.result) ? result.result.at(-1) : undefined
  const parsed = safeParse(envelope, last?.type === 'text' ? last.text : result.result)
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
  // An observation without an image still lists the windows and targets as text, and it is no tool error.
  if (toolName === 'computer_observe') {
    return !isError && !result.isError && !data && parsed.output.content?.some(part => part.type === 'text')
      ? 'no-screenshot'
      : 'unknown'
  }
  if (!data)
    return 'unknown'

  // The service checks the arguments of an action before it sends the action.
  if (toolName === 'computer_act' && data.status === 'invalid_params')
    return 'not-run'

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
  if (result.isError || isError)
    return 'unknown'
  // The Host records a delivery only when the backend confirms the input.
  if (toolName === 'computer_act' && data.status === 'executed' && execution?.status === 'delivered')
    return 'delivered'
  if (!verification)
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

  return 'unknown'
}
