import type { AssistantTurn, SystemTurn } from '../messages/types'

import { APICallError } from '@xsai/shared'

// A 400 with one of these reasons comes from the size or the images of the request, not from the account or the model.
const CONTENT_REJECTION_PATTERN = /context|too long|too large|too many tokens|token limit|image/iu

/**
 * Whether the provider rejected one request for its size or its content.
 * The service itself works, so a smaller request without images can still succeed.
 * An error with the account, the network, or the service fails the same way again, so it is not recoverable.
 */
export function isRecoverableRequestError(error: unknown): error is APICallError {
  if (!(error instanceof APICallError))
    return false
  if (error.statusCode === 413)
    return true
  return error.statusCode === 400 && CONTENT_REJECTION_PATTERN.test(error.responseBody ?? '')
}

/** Carries a recoverable provider rejection and the rounds that finished before it, so the same turn can go on. */
export class RecoverableRequestFailure extends Error {
  constructor(
    readonly failure: APICallError,
    readonly partialTurn: AssistantTurn | undefined,
  ) {
    super(failure.message, { cause: failure })
  }
}

/**
 * What the model reads after a rejected request, as the observation of that step.
 * The model decides what comes next: another way to do the task, or a reply that explains the failure.
 */
export function requestFailureObservation(failure: APICallError): SystemTurn {
  const body = (failure.responseBody ?? '').trim()
  return {
    type: 'system',
    id: 'request-failure',
    authority: 'context',
    content: [{
      type: 'text',
      text: [
        `[The model service rejected your last request with HTTP ${failure.statusCode}${body ? `: ${body.length > 300 ? `${body.slice(0, 297)}…` : body}` : ''}.]`,
        '[This request leaves every image out, so you cannot see earlier images now. Do not repeat the step that made the request too large. Go on with the task another way, or tell the owner what happened and what they can do.]',
      ].join('\n'),
    }],
  }
}
