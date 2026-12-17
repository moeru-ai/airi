import type { ChatFailure } from '@proj-airi/core-agent'

import { errorMessageFrom } from '@moeru/std'
import { classifyFailure } from '@proj-airi/core-agent'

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

const PAYMENT_REQUIRED_PATTERN = /\b(?:(?:http(?:\/\d+(?:\.\d+)?)?|status(?:[\s_-]*code)?|sent)(?:[:=]\s*|\s+)|failed[:=]\s*)402\b|\b402\s*(?:response|payment[\s_-]*required)\b|PAYMENT_REQUIRED|insufficient[\s_-]*flux/i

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

function isPaymentRequiredStatusObject(error: object): boolean {
  return ('status' in error && error.status === 402)
    || ('statusCode' in error && error.statusCode === 402)
    || ('response' in error && typeof error.response === 'object' && error.response !== null && 'status' in error.response && error.response.status === 402)
}

function isPaymentRequiredErrorInternal(error: unknown, visited: Set<unknown>): boolean {
  if (error === null || error === undefined)
    return false

  if (typeof error === 'object') {
    if (visited.has(error))
      return false
    visited.add(error)
  }

  const failure = classifyFailure(error)
  if (failure && chatErrorKindOf(failure) === 'no-credit')
    return true

  if (typeof error === 'object' && isPaymentRequiredStatusObject(error))
    return true

  const message = typeof error === 'string' ? error : errorMessageFrom(error)
  if (typeof message === 'string' && PAYMENT_REQUIRED_PATTERN.test(message))
    return true

  if (typeof error === 'object' && 'cause' in error && error.cause !== undefined)
    return isPaymentRequiredErrorInternal(error.cause, visited)

  return false
}

/**
 * Reports whether an error indicates HTTP 402 or insufficient Flux credit.
 * Checks structured failure metadata first, then falls back to serialized
 * messages and wrapped causes across IPC or WebSocket boundaries.
 */
export function isPaymentRequiredError(error: unknown): boolean {
  return isPaymentRequiredErrorInternal(error, new Set())
}
