import type { Conversation } from '@proj-airi/core-agent'
import type { TextGenerationRouteGuard } from '@proj-airi/stage-ui/composables/text-generation'

import type { AutoApprovalReviewRequest, AutoApprovalReviewResult } from '../../../shared/eventa/terminal-approval'

import { autoApprovalReviewPrompt, buildAutoReviewTranscript, formatAutoReviewUserMessage, parseFastAutoReview, parseThinkingAutoReview, sanitizeAutoApprovalCard, stripPairedReasoningBlocks } from '../../../shared/auto-approval-review'

interface AutoReviewRouteBinding {
  providerId: string
  model: string
  guard: TextGenerationRouteGuard
}

interface ReviewSelection {
  provider: string
  model: string
}

/** An active task keeps its original route. Account defaults apply to ordinary reviews only. */
export function resolveAutoReviewRoute(
  binding: AutoReviewRouteBinding | undefined,
  sessionSelection: () => ReviewSelection | undefined,
  accountSelection: () => ReviewSelection,
): { selection: ReviewSelection, guard?: TextGenerationRouteGuard } {
  if (!binding)
    return { selection: sessionSelection() ?? accountSelection() }

  const { providerId, model, guard } = binding
  const assertCurrent = () => {
    guard.contextDispatch.assertCurrent()
    const selected = sessionSelection()
    if (!selected || selected.provider !== providerId || selected.model !== model)
      throw new Error('The task provider or model changed before Auto review')
  }
  assertCurrent()
  return {
    selection: { provider: providerId, model },
    guard: { ...guard, contextDispatch: { ...guard.contextDispatch, assertCurrent } },
  }
}

export interface AutoApprovalReviewRunOptions {
  request: AutoApprovalReviewRequest
  signal: AbortSignal
  consciousnessConfigured: boolean
  messages: readonly unknown[]
  generateText: (conversation: Conversation, signal: AbortSignal) => Promise<string>
}

/**
 * Runs one Auto approval review stage in the renderer.
 * A missing consciousness model or an aborted signal throws so Main can fail closed.
 */
export async function runAutoApprovalReview(options: AutoApprovalReviewRunOptions): Promise<AutoApprovalReviewResult> {
  if (options.signal.aborted)
    throw options.signal.reason ?? new Error('Auto review was cancelled.')
  if (!options.consciousnessConfigured)
    throw new Error('Auto review needs a configured consciousness model.')
  const excerpt = buildAutoReviewTranscript(options.messages)
  const card = sanitizeAutoApprovalCard(options.request.card)
  const conversation: Conversation = { turns: [
    { id: 'auto-approval-instructions', type: 'system', authority: 'system', content: [{ type: 'text', text: autoApprovalReviewPrompt(card, options.request.stage) }] },
    { id: 'auto-approval-card', type: 'user', content: [{ type: 'text', text: formatAutoReviewUserMessage(card, excerpt.transcript) }] },
  ] }
  const reply = await options.generateText(conversation, options.signal)
  const cleaned = stripPairedReasoningBlocks(reply)
  const parsed = options.request.stage === 'fast' ? parseFastAutoReview(cleaned) : parseThinkingAutoReview(cleaned)
  return {
    decision: parsed.decision,
    reasonCode: parsed.reasonCode,
    hasUserTranscript: excerpt.hasUserTranscript,
    ...(parsed.detail ? { detail: parsed.detail } : {}),
  }
}
