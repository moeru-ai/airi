import { errorMessageFrom } from '@moeru/std'

/** The retrieval bridge reads reason while the worker reads the error message. */
export function checkpointError(cause: unknown) {
  if (cause instanceof Error && 'reason' in cause && (cause.reason === 'deadline' || cause.reason === 'cancelled'))
    return cause
  const message = typeof cause === 'string' ? cause : errorMessageFrom(cause)
  const reason = message === 'deadline' || message === 'cancelled' ? message : 'internal-failure'
  return Object.assign(new Error(reason, { cause }), { reason })
}
