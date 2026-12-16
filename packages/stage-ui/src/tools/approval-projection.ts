import type { Conversation, GenerationRound, ProviderContinuation } from '@proj-airi/core-agent'

import { approvalOutcomeOf } from './approval'

/**
 * What the model reads of a settled approval: the status, the note, and the decision. The request and the batch are
 * for the card, and the request repeats what the model sent. Any other text stays as it is.
 */
function projectResult(text: string): string {
  const outcome = approvalOutcomeOf(text)
  if (!outcome || outcome.status === 'problems')
    return text
  return JSON.stringify({ status: outcome.status, note: outcome.note, ...(outcome.decision ? { decision: outcome.decision } : {}) })
}

function projectContinuation(continuation: ProviderContinuation, calls: Set<string>): ProviderContinuation {
  // Native replay can bypass portable content, so the same result is reduced there too, by its call id.
  if (continuation.protocol === 'chat-completions') {
    return { ...continuation, data: continuation.data.map(message => message.role === 'tool' && calls.has(message.tool_call_id)
      ? { ...message, content: typeof message.content === 'string'
          ? projectResult(message.content)
          : message.content.map(part => part.type === 'text' ? { ...part, text: projectResult(part.text) } : part) }
      : message) }
  }
  return { ...continuation, data: continuation.data.map(item => item.type === 'function_call_output' && calls.has(item.call_id)
    ? { ...item, output: typeof item.output === 'string'
        ? projectResult(item.output)
        : item.output.map(part => part.type === 'input_text' ? { ...part, text: projectResult(part.text) } : part) }
    : item) }
}

function projectRound(round: GenerationRound): GenerationRound {
  const calls = new Set<string>()
  const toolInvocations = round.toolInvocations.map((call) => {
    if (call.execution.status !== 'succeeded')
      return call
    const output = call.execution.output.map((part) => {
      if (part.type !== 'text')
        return part
      const text = projectResult(part.text)
      if (text === part.text)
        return part
      calls.add(call.callId)
      return { ...part, text }
    })
    return calls.has(call.callId) ? { ...call, execution: { ...call.execution, output } } : call
  })
  return calls.size ? { ...round, toolInvocations, continuation: round.continuation ? projectContinuation(round.continuation, calls) : undefined } : round
}

/**
 * Reduces the results of approval calls in request copies to what the model needs.
 *
 * Use when:
 * - A chat request is prepared. The stored history keeps the whole result, so the card still shows the request later.
 *
 * Returns:
 * - The same conversation when it holds no approval result.
 */
export function projectApprovalHistory(conversation: Conversation): Conversation {
  let changed = false
  const turns = conversation.turns.map((turn) => {
    if (turn.type !== 'assistant')
      return turn
    const rounds = turn.rounds.map(projectRound)
    if (rounds.every((round, index) => round === turn.rounds[index]))
      return turn
    changed = true
    return { ...turn, rounds }
  })
  return changed ? { ...conversation, turns } : conversation
}
