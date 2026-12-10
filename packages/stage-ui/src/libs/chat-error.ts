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

