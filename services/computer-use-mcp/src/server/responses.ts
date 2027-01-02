import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import type {
  ActionInvocation,
  ExecutionTarget,
  PendingActionRecord,
  PolicyDecision,
  ScreenshotArtifact,
} from '../types'

import { canInlineScreenshot, formatOversizedScreenshotNote, imageContent, textContent } from './content'
import { describeExecutionTarget, describeForegroundContext, describePolicy, describeTerminalBackend } from './formatters'

export function buildApprovalResponse(
  pending: PendingActionRecord,
  decision: PolicyDecision,
  context: { available: boolean, appName?: string, windowTitle?: string },
  transparency?: {
    intent?: string
    approvalReason?: string
    advisorySummary?: string
  },
): CallToolResult {
  const baseText = `Approval required for ${pending.action.kind}. Pending action id: ${pending.id}. Context: ${describeForegroundContext(context)}. Policy: ${describePolicy(decision)}.`
  const transparencyText = transparency
    ? `\n\nWhy: ${transparency.approvalReason || 'Policy requires approval for this action.'}\nIntent: ${transparency.intent || pending.action.kind}${transparency.advisorySummary ? `\nStrategy notes: ${transparency.advisorySummary}` : ''}`
    : ''

  return {
    content: [
      textContent(`${baseText}${transparencyText}`),
    ],
    structuredContent: {
      status: 'approval_required',
      pendingActionId: pending.id,
      preparedTerminal: pending.preparedTerminal,
      preparedGrounding: pending.preparedGrounding,
      toolName: pending.toolName,
      action: pending.action,
      policy: decision,
      context,
      transparency: transparency
        ? {
            intent: transparency.intent,
            approvalReason: transparency.approvalReason,
            advisorySummary: transparency.advisorySummary,
          }
        : undefined,
    },
  }
}

export function buildDeniedResponse(decision: PolicyDecision, context: { available: boolean, appName?: string, windowTitle?: string }, executionTarget: ExecutionTarget, terminalBackend?: string): CallToolResult {
  if (terminalBackend) {
    const reasons = decision.reasons.join(', ') || 'policy denied the request'
    return {
      isError: true,
      content: [textContent(`Terminal request denied before Shell dispatch. ${reasons}. ${describeTerminalBackend(terminalBackend)}`)],
      structuredContent: { status: 'denied', policy: decision, terminalBackend },
    }
  }
  return {
    isError: true,
    content: [
      textContent(
        `Action denied. Target: ${describeExecutionTarget(executionTarget)}. Context: ${describeForegroundContext(context)}. Reasons: ${decision.reasons.join('; ') || 'policy denied the request'}.`,
      ),
    ],
    structuredContent: {
      status: 'denied',
      policy: decision,
      context,
      executionTarget,
    },
  }
}

export function buildExecutionErrorResponse(params: {
  errorMessage: string
  action: ActionInvocation
  context: { available: boolean, appName?: string, windowTitle?: string }
  executionTarget: ExecutionTarget
  terminalBackend?: string
  policy: PolicyDecision
  repairSuggestion?: Record<string, unknown>
}): CallToolResult {
  const repairText = typeof params.repairSuggestion?.reactionText === 'string'
    ? ` ${params.repairSuggestion.reactionText}`
    : ''
  return {
    isError: true,
    content: [
      textContent(
        params.terminalBackend
          ? `Action ${params.action.kind} failed: ${params.errorMessage} ${describeTerminalBackend(params.terminalBackend)}`
          : `Action ${params.action.kind} failed on ${describeExecutionTarget(params.executionTarget)}: ${params.errorMessage}${repairText}`,
      ),
    ],
    structuredContent: {
      status: 'failed',
      action: params.action.kind,
      context: params.context,
      executionTarget: params.executionTarget,
      terminalBackend: params.terminalBackend,
      policy: params.policy,
      error: params.errorMessage,
      repairSuggestion: params.repairSuggestion,
    },
  }
}

export function buildSuccessResponse(params: {
  summary: string
  screenshot?: ScreenshotArtifact
  structuredContent: Record<string, unknown>
}): CallToolResult {
  const inlineImage = params.screenshot && canInlineScreenshot(params.screenshot)
  const summary = params.screenshot && !inlineImage
    ? `${params.summary} ${formatOversizedScreenshotNote(params.screenshot)}`
    : params.summary
  return {
    content: [
      textContent(summary),
      ...(inlineImage && params.screenshot ? [imageContent(params.screenshot)] : []),
    ],
    structuredContent: params.structuredContent,
  }
}
