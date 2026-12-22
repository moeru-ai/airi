import type { ChatFailure } from '../types/chat'

import { HttpError, XSAIError } from '@xsai/shared'

import { ContextAdmissionError } from '../messages/context-token-usage'
import { DecisionStepLimitReached } from './decision-budget'

/** A send that cannot start because the chat is not set up, for example a character without a chat model. */
export class ChatSetupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChatSetupError'
  }
}

/**
 * A provider request that got no response. `fetch` rejects with a `TypeError` or an xsAI `network-error`
 * for a network failure. The request runtime wraps only the rejections of its own provider request,
 * so a `TypeError` in other code stays itself.
 */
export class NetworkFailure extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause })
    this.name = 'NetworkFailure'
  }
}

/**
 * Sorts a failed send by where it came from. The error card and the agent loop read this tag, never the error text.
 * - `setup`: the send did not start, because the chat is not set up.
 * - `network`: the request got no response, or none in time.
 * - `upstream`: the model service answered with an HTTP error. The AIRI service and a third-party service are the same
 *   kind. The status is the only part that every service shapes the same way.
 * - `agent-loop`: the loop stopped itself, for example at its step budget or when the context does not fit.
 *
 * Returns `undefined` for an error of no known origin. The card then shows its text as it is.
 */
export function classifyFailure(error: unknown): ChatFailure | undefined {
  if (error instanceof ChatSetupError)
    return { origin: 'setup' }
  if (HttpError.isInstance(error))
    return { origin: 'upstream', status: error.status }
  if (error instanceof NetworkFailure || (XSAIError.isInstance(error) && error.code === 'network-error'))
    return { origin: 'network' }
  // `withRequestTimeout` in stage-shared aborts a request with this DOMException name.
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return { origin: 'network', timeout: true }
  if (error instanceof ContextAdmissionError || error instanceof DecisionStepLimitReached)
    return { origin: 'agent-loop' }
  return undefined
}
