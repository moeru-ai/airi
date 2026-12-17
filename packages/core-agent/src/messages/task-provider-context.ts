import type { Conversation, GenerationRound, ProviderContinuation } from './types'

import * as v from 'valibot'

interface TaskProvenance {
  sessionId: string
  taskScope: string
}

const scopePart = v.nullable(v.string())
// v1 scopes carry five parts; the versioned route tag adds the sixth.
const scopePartsSchema = v.union([
  v.tuple([scopePart, scopePart, scopePart, scopePart, scopePart]),
  v.tuple([scopePart, scopePart, scopePart, scopePart, scopePart, scopePart]),
])

function scopeParts(scope: string) {
  let value: unknown
  try {
    value = JSON.parse(scope)
  }
  catch {
    throw new Error('Malformed task provider continuation scope')
  }
  const result = v.safeParse(scopePartsSchema, value)
  if (!result.success)
    throw new Error('Malformed task provider continuation scope')
  return result.output
}

function checkProvenance(continuation: ProviderContinuation, expected: TaskProvenance) {
  const parts = scopeParts(continuation.scope)
  if (parts[3] !== expected.sessionId || parts[4] !== expected.taskScope || !Array.isArray(continuation.data))
    throw new Error('A stored provider continuation does not belong to this task and session')
  return parts.length === 6
}

export function assertTaskRoundProvenance(round: GenerationRound, expected: TaskProvenance) {
  if (round.projectionIssues.length
    || round.toolInvocations.some(call => !['succeeded', 'failed'].includes(call.execution.status))) {
    throw new Error('The task contains an incomplete or unsupported tool round')
  }
  const invocations = new Map(round.toolInvocations.map(call => [call.id, call]))
  const toolReferences = round.content.filter(part => part.type === 'tool')
  if (invocations.size !== round.toolInvocations.length || new Set(round.toolInvocations.map(call => call.callId)).size !== invocations.size
    || new Set(toolReferences.map(part => part.invocationId)).size !== invocations.size
    || toolReferences.length !== invocations.size || toolReferences.some(part => !invocations.has(part.invocationId))) {
    throw new Error('A task tool call and its receipt cannot be correlated')
  }
  const decisions = round.modelDecisions ?? []
  if (new Set(decisions.map(decision => decision.id)).size !== decisions.length)
    throw new Error('A task round contains duplicate model decisions')
  for (const decision of decisions) {
    const call = invocations.get(decision.id)
    if (!call || call.callId !== decision.callId || call.name !== decision.name || call.arguments !== decision.arguments)
      throw new Error('A task tool receipt differs from its model decision')
  }
  if (round.continuation) {
    checkProvenance(round.continuation, expected)
    if (round.continuation.protocol === 'responses'
      && round.continuation.data.some(item => !item.type || !['message', 'function_call', 'function_call_output', 'reasoning'].includes(item.type))) {
      throw new Error('This task contains a provider-managed item without a supported stateless representation')
    }
  }
}

function validatePortable(round: GenerationRound, continuation: ProviderContinuation) {
  const native = continuation.protocol === 'responses'
    ? continuation.data
    : []
  if (native.some(item => !item.type || !['message', 'function_call', 'function_call_output', 'reasoning'].includes(item.type))
    || round.content.some(part => part.type === 'text' && part.citations?.length)
    || (!round.toolInvocations.length && !round.content.some(part => part.type !== 'tool' && (!('text' in part) || part.text.trim())))) {
    throw new Error('This task has native-only evidence that cannot be continued on a different provider route')
  }
}

/**
 * Keeps native data on its exact versioned route. A fresh route gets only portable evidence;
 * historical provider-assigned call IDs get local aliases on the request copy, not on disk.
 */
export function projectTaskProviderContext(source: Conversation, target: TaskProvenance & {
  scope: string
  protocol: ProviderContinuation['protocol']
}): Conversation {
  const used = new Set(source.turns.flatMap(turn => turn.type === 'assistant'
    ? turn.rounds.flatMap(round => round.toolInvocations.map(call => call.callId))
    : []))
  let sequence = 0
  function alias() {
    let id: string
    do {
      id = `call_airi_history_${(++sequence).toString(36)}`
    } while (used.has(id))
    used.add(id)
    return id
  }

  return { turns: source.turns.map((turn) => {
    if (turn.type !== 'assistant')
      return turn
    return { ...turn, rounds: turn.rounds.map((round) => {
      assertTaskRoundProvenance(round, target)
      const continuation = round.continuation
      if (!continuation)
        return round
      const boundRoute = checkProvenance(continuation, target)
      const nativeStateless = continuation.protocol !== 'responses'
        || !continuation.data.some(item => item.type === 'reasoning' && !item.encrypted_content)
      if (boundRoute && nativeStateless && continuation.scope === target.scope && continuation.protocol === target.protocol)
        return round
      validatePortable(round, continuation)
      const ids = new Map(round.toolInvocations.map(call => [call.id, alias()]))
      return {
        ...round,
        continuation: undefined,
        modelDecisions: round.modelDecisions?.map(decision => ({ ...decision, callId: ids.get(decision.id)! })),
        toolInvocations: round.toolInvocations.map(call => ({ ...call, callId: ids.get(call.id)! })),
      }
    }) }
  }) }
}
