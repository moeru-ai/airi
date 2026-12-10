import { DRAW_CARD_TOOL_NAME } from '../tools/draw-card'

/** A chat error kind that has its own title and hint for the user. */
export type ChatErrorKind
  = | 'too-large'
    | 'auth'
    | 'no-credit'
    | 'rate-limit'
    | 'not-found'
    | 'bad-request'
    | 'server'
    | 'timeout'
    | 'network'

export interface ChatErrorSummary {
  kind: ChatErrorKind
  /** The HTTP status of a provider response, when the error came from one. */
  status?: number
  /** The message that the service put in its response body, when it gave a readable one. */
  serviceMessage?: string
}

// xsai formats a failed provider response as `Remote sent <status> response: <body>`.
const REMOTE_RESPONSE_PATTERN = /^Remote sent (\d{3}) response:([\s\S]*)$/u
// `withRequestTimeout` in stage-shared rejects with this text.
const TIMEOUT_PATTERN = /^No response within \d+ ms\b|\btimed? ?out\b/iu
// Chromium, Firefox, and WebKit word a failed `fetch` differently.
const NETWORK_PATTERN = /^(?:TypeError: )?(?:Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed|fetch failed)$/iu

function kindFromStatus(status: number): ChatErrorKind | undefined {
  if (status === 413)
    return 'too-large'
  if (status === 401 || status === 403)
    return 'auth'
  // The AIRI API answers 402 when the account has no Flux left for the request.
  if (status === 402)
    return 'no-credit'
  if (status === 429)
    return 'rate-limit'
  if (status === 404)
    return 'not-found'
  if (status === 408 || status === 504)
    return 'timeout'
  if (status >= 500)
    return 'server'
  if (status >= 400)
    return 'bad-request'
  return undefined
}

function messageFromBody(body: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  }
  catch {
    // A short plain-text body is readable as it is. HTML error pages are not.
    const text = body.trim()
    return text && text.length <= 200 && !text.startsWith('<') ? text : undefined
  }

  if (typeof parsed !== 'object' || parsed === null)
    return undefined

  const record = parsed as Record<string, unknown>
  const error = record.error
  if (typeof error === 'object' && error !== null && typeof (error as Record<string, unknown>).message === 'string')
    return (error as Record<string, string>).message
  if (typeof record.message === 'string')
    return record.message
  if (typeof error === 'string')
    return error
  return undefined
}

/**
 * Sorts a stored chat error into a kind that the error card explains in plain words.
 * Returns `undefined` for an error that has no known shape. The card then shows the text as it is.
 */
export function summarizeChatError(content: string): ChatErrorSummary | undefined {
  const text = content.trim()

  const remote = REMOTE_RESPONSE_PATTERN.exec(text)
  if (remote) {
    const status = Number(remote[1])
    const kind = kindFromStatus(status)
    if (!kind)
      return undefined
    const serviceMessage = messageFromBody(remote[2].trim())?.trim()
    return {
      kind,
      status,
      // A service can put a whole stack trace in its message. The card keeps one short line of it.
      serviceMessage: serviceMessage && serviceMessage.length > 200 ? `${serviceMessage.slice(0, 197)}…` : serviceMessage || undefined,
    }
  }

  if (TIMEOUT_PATTERN.test(text))
    return { kind: 'timeout' }
  if (NETWORK_PATTERN.test(text))
    return { kind: 'network' }
  return undefined
}

// A 400 with one of these reasons comes from the size or the images of the request, not from the account or the model.
const CONTENT_REJECTION_PATTERN = /context|too long|too large|too many tokens|token limit|image/iu

/**
 * Whether the chat model can still answer once the request leaves out its images.
 * The model service works, but this request was too large or held content that the service rejected.
 * An error with the account, the network, or the service itself fails again in the same way, so it is not recoverable.
 */
export function isRecoverableChatError(summary: ChatErrorSummary | undefined): boolean {
  if (summary?.kind === 'too-large')
    return true
  return summary?.kind === 'bad-request' && CONTENT_REJECTION_PATTERN.test(summary.serviceMessage ?? '')
}

/** The notice source of a turn that asks the character to explain a failed send. */
export const CHAT_ERROR_NOTICE_SOURCE = 'airi:chat-error'

/** The notice that asks the character to explain a recoverable failure. The model reads it. The owner does not. */
export function chatErrorNoticeText(error: string): string {
  return [
    'Your last reply did not reach the owner. The model service rejected the request because it was too large or held content that it does not accept, often a screenshot or an attachment.',
    'This request leaves every image out, so you cannot see earlier images now.',
    'Tell the owner what went wrong and what they can do next, in your own voice and in one or two short sentences.',
    // The card rules keep "one short fact" in text, so without this line a model almost never draws the card.
    `When ${DRAW_CARD_TOOL_NAME} is in your tools, also draw one small card for this failure, even though it is short: a title that names the problem, a Text with what the owner can do, and Suggestions with one or two next messages that avoid the failed action.`,
    'Do not try the failed action again now.',
    `The error was: ${error.length > 300 ? `${error.slice(0, 297)}…` : error}`,
  ].join('\n')
}
