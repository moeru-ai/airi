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
