import type { AssistantTurn, ContextSegment, GenerationRound, InputSegment, ModelDecisionRecord, SegmentRefusal, SegmentText, SegmentToolCall, SegmentToolResult, ToolInvocation, Turn } from './types'

/** Adapter-local content records used while decoding and encoding protocol messages. Not stored in Conversation. */
export type ProjectionEntry = { id: string, source?: string, metadata?: Record<string, unknown> } & (
  | { role: 'user', segments: (InputSegment | ContextSegment)[] }
  | { role: 'assistant', segments: (SegmentText | SegmentRefusal | SegmentToolCall | ContextSegment)[] }
  | { role: 'tool', segments: SegmentToolResult[] }
  | { role: 'system' | 'developer' | 'context' | 'event' | 'summary', segments: (SegmentText | ContextSegment)[] }
)

/** Decodes one known model step. Tool results correlate only with calls in this round. */
export function readRound(id: string, entries: ProjectionEntry[]): GenerationRound {
  const round: GenerationRound = { id, content: [], modelDecisions: [], toolInvocations: [], projectionIssues: [] }
  for (const entry of entries) {
    for (const segment of entry.segments) {
      if (segment.type === 'tool-call') {
        if (round.toolInvocations.some(call => call.callId === segment.callId)) {
          round.projectionIssues.push(`Duplicate tool call ${segment.callId} in round ${id}`)
          continue
        }
        const invocationId = `${id}/${segment.callId}`
        const decision: ModelDecisionRecord = {
          id: invocationId,
          callId: segment.callId,
          name: segment.name,
          arguments: segment.arguments,
          decidedAt: new Date().toISOString(),
        }
        round.content.push({ type: 'tool', invocationId })
        round.modelDecisions!.push(decision)
        round.toolInvocations.push({ id: invocationId, callId: segment.callId, name: segment.name, arguments: segment.arguments, execution: { status: 'pending' } })
      }
      else if (segment.type === 'tool-result') {
        const invocation = round.toolInvocations.find(call => call.callId === segment.callId)
        if (invocation)
          invocation.execution = { status: 'succeeded', output: segment.content }
        else
          round.projectionIssues.push(`Tool result ${segment.callId} has no call in round ${id}`)
      }
      else if (entry.role === 'assistant') {
        if (segment.type !== 'image' && segment.type !== 'audio' && segment.type !== 'file')
          round.content.push(segment)
      }
    }
  }
  return round
}

/**
 * Reads existing Chat-shaped history at its storage boundary. Each assistant message starts a
 * round; following tool results belong to it. Runtime adapters use SDK step boundaries instead.
 */
export function readTurns(entries: ProjectionEntry[]): Turn[] {
  const turns: Turn[] = []
  let assistant: AssistantTurn | undefined
  let pending: ProjectionEntry[] = []
  function flush() {
    if (assistant && pending.length) {
      assistant.rounds.push(readRound(`${assistant.id}/${assistant.rounds.length}`, pending))
      pending = []
    }
  }
  for (const entry of entries) {
    if (entry.role === 'assistant' || entry.role === 'tool') {
      if (!assistant) {
        assistant = { type: 'assistant', id: entry.id, status: 'completed', rounds: [] }
        turns.push(assistant)
      }
      if (entry.role === 'assistant')
        flush()
      pending.push(entry)
      continue
    }
    flush()
    assistant = undefined
    if (entry.role === 'user')
      turns.push({ type: 'user', id: entry.id, content: entry.segments })
    else
      turns.push({ type: 'system', id: entry.id, authority: entry.role === 'system' || entry.role === 'developer' ? entry.role : 'context', content: entry.segments })
  }
  flush()
  return turns
}

/** A provider rejects a request with a call that has no result, so an adapter sends only settled calls. */
export function isSettled(invocation: ToolInvocation): invocation is ToolInvocation & { execution: { output: InputSegment[] } } {
  return invocation.execution.status === 'succeeded' || invocation.execution.status === 'failed'
}

/**
 * Expands one round for a protocol adapter without duplicating stored calls or results.
 * Omits the calls that have no result. The stored round keeps them.
 */
export function projectRound(round: GenerationRound): ProjectionEntry[] {
  if (round.projectionIssues.length)
    throw new Error(`Round ${round.id} cannot be projected: ${round.projectionIssues.join('; ')}`)
  const entries: ProjectionEntry[] = []
  const segments: Extract<ProjectionEntry, { role: 'assistant' }>['segments'] = []
  for (const part of round.content) {
    // Empty text says nothing, and some providers reject an assistant message with empty content. A reply that holds
    // only a card, or only reasoning, has such text and no call, so it sends no assistant message.
    if (part.type === 'text' && !part.text)
      continue
    if (part.type !== 'tool') {
      segments.push(part)
      continue
    }
    const invocation = round.toolInvocations.find(call => call.id === part.invocationId)
    if (!invocation)
      throw new Error(`Missing tool invocation ${part.invocationId}`)
    if (!isSettled(invocation))
      continue
    const decision = round.modelDecisions?.find(item => item.id === invocation.id)
    segments.push({ type: 'tool-call', callId: decision?.callId ?? invocation.callId, name: decision?.name ?? invocation.name, arguments: decision?.arguments ?? invocation.arguments })
  }
  if (segments.length)
    entries.push({ id: round.id, role: 'assistant', segments })
  for (const invocation of round.toolInvocations) {
    if (isSettled(invocation))
      entries.push({ id: invocation.id, role: 'tool', segments: [{ type: 'tool-result', callId: invocation.callId, content: invocation.execution.output }] })
  }
  return entries
}

/** Adds the stored decision-budget result to provider context without treating it as business verification. */
export function projectStopReason(turn: AssistantTurn): ProjectionEntry | undefined {
  if (turn.stopReason?.type !== 'step-limit')
    return undefined

  return {
    id: `${turn.id}/stop-reason`,
    role: 'context',
    segments: [{
      type: 'domain-event',
      eventType: 'agent-decision-step-limit',
      payload: {
        maxSteps: turn.stopReason.maxSteps,
        completedSteps: turn.stopReason.completedSteps,
        reason: turn.stopReason.reason,
        goalState: turn.taskOutcome === 'verified' ? 'verified' : 'not-verified',
      },
    }],
  }
}

/** Application context becomes user-level data; trusted instructions retain their declared authority. */
export function projectInput(turn: Exclude<Turn, AssistantTurn>): ProjectionEntry {
  if (turn.type === 'user')
    return { id: turn.id, role: 'user', segments: turn.content }
  return { id: turn.id, role: turn.authority === 'context' ? 'context' : turn.authority, segments: turn.content }
}
