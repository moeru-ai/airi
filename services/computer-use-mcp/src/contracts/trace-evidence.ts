import type { SessionTraceEntry } from '../types'
import type { AgentExecutionContracts, AuthorizationContract } from './agent-execution'

interface AttemptProjection {
  authorization: AuthorizationContract['status'] | 'unknown'
  dispatch: 'not_dispatched' | 'delivered' | 'unknown'
  result: 'not_run' | 'unknown'
}

export function projectAttempt(contracts?: AgentExecutionContracts): AttemptProjection {
  if (!contracts)
    return { authorization: 'unknown', dispatch: 'unknown', result: 'unknown' }
  const { authorization: { status: authorization }, execution, businessVerification } = contracts
  if (execution.status === 'not_started' && execution.dispatch === 'not_started' && execution.doNotReplay === false
    && businessVerification.status === 'not_run') {
    return { authorization, dispatch: 'not_dispatched', result: 'not_run' }
  }

  if (execution.status === 'delivered' && execution.dispatch === 'accepted' && execution.doNotReplay === false
    && (authorization === 'granted' || authorization === 'not_required')) {
    return { authorization, dispatch: 'delivered', result: 'unknown' }
  }
  return { authorization, dispatch: 'unknown', result: 'unknown' }
}

/**
 * Report facts at one in-memory trace event. A later approval or observation cannot change this event.
 * The session trace has no task binding or application readbacks.
 */
export function projectTraceEvent({ event, contracts, result, policy }: SessionTraceEntry): AttemptProjection {
  const unknown: AttemptProjection = { authorization: 'unknown', dispatch: 'unknown', result: 'unknown' }
  if (!contracts || event === 'dispatching')
    return unknown

  const attempt = projectAttempt(contracts)
  if (event === 'executed' || event === 'failed') {
    // Only a published outcome links the dispatch marker to its original decision.
    if (!result?.dispatchId || result.dispatchId !== contracts.modelDecision.decisionId)
      return unknown
    if (event === 'failed' || attempt.dispatch === 'not_dispatched')
      return unknown
    // An execution cannot prove that the host granted approval.
    const authorization = !policy.requiresApproval && attempt.authorization === 'not_required' ? 'not_required' : 'unknown'
    return { ...attempt, authorization }
  }

  if (attempt.dispatch !== 'not_dispatched')
    return unknown
  if (event === 'requested')
    return { ...attempt, authorization: 'unknown' }
  return attempt
}
