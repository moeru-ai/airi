import type { ChatFailure } from '@proj-airi/core-agent'

/** A card kind with its own title and hint. Each one comes from the origin of a failure, never from its text. */
export type ChatErrorKind
  = | 'setup'
    | 'network'
    | 'timeout'
    | 'agent-loop'
    | 'too-large'
    | 'auth'
    | 'no-credit'
    | 'rate-limit'
    | 'not-found'
    | 'bad-request'
    | 'server'

function upstreamKind(status: number): ChatErrorKind | undefined {
  if (status === 401 || status === 403)
    return 'auth'
  // The AIRI service answers 402 when the account has no Flux left for the request.
  if (status === 402)
    return 'no-credit'
  if (status === 404)
    return 'not-found'
  if (status === 408 || status === 504)
    return 'timeout'
  if (status === 413)
    return 'too-large'
  if (status === 429)
    return 'rate-limit'
  if (status >= 500)
    return 'server'
  if (status >= 400)
    return 'bad-request'
  return undefined
}

/** The card kind of a tagged failure. Returns `undefined` for a status that has no card of its own. */
export function chatErrorKindOf(failure: ChatFailure): ChatErrorKind | undefined {
  switch (failure.origin) {
    case 'setup':
      return 'setup'
    case 'network':
      return failure.timeout ? 'timeout' : 'network'
    case 'agent-loop':
      return 'agent-loop'
    case 'upstream':
      return upstreamKind(failure.status)
  }
}
