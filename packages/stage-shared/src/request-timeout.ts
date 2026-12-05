/** Time that an AIRI API request waits for the response headers. */
export const DEFAULT_RESPONSE_TIMEOUT_MS = 15_000

/**
 * Time that an official generation request (chat, speech, transcription) waits for the response headers.
 * The API tries LLM upstreams for up to 60 s before it answers. This value adds a margin.
 */
export const GENERATION_RESPONSE_TIMEOUT_MS = 75_000

export interface ResponseTimeoutStart {
  /**
   * Starts the response deadline when this promise settles, not when the request starts.
   *
   * Use it for a streamed request body. Chromium returns the response of a half-duplex upload only after the body ends,
   * so a live upload, for example microphone audio, must not count against the deadline.
   */
  startAfter?: Promise<unknown>
}

export interface ResponseTimeoutOptions {
  /** Time to wait for the response headers. `null` waits without a limit. */
  responseTimeoutMs?: number | null
}

/**
 * Runs a fetch that fails when the response headers do not arrive in time.
 *
 * Use when:
 * - A request goes to a server that can stall, and the caller must not wait forever.
 *
 * Expects:
 * - The caller's signal, from `init.signal` or a `Request` input, still cancels the request.
 *
 * - `start.startAfter`, when present, delays the deadline until a streamed request body ends.
 *
 * Returns:
 * - The response. The limit ends when the headers arrive, so a streamed response body can last longer.
 *   On timeout, the promise rejects with a `TimeoutError` `DOMException`.
 */
export async function fetchWithResponseTimeout(
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number | null,
  start?: ResponseTimeoutStart,
): Promise<Response> {
  if (timeoutMs === null)
    return await fetcher(input, init)

  const controller = new AbortController()
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const startDeadline = () => {
    if (settled)
      return
    timer = setTimeout(() => {
      controller.abort(new DOMException(`No response within ${timeoutMs} ms`, 'TimeoutError'))
    }, timeoutMs)
  }
  if (start?.startAfter)
    void start.startAfter.then(startDeadline, startDeadline)
  else
    startDeadline()
  // `init.signal` replaces the signal of a Request input, as fetch does. Keep the caller's signal in both cases.
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal

  try {
    return await fetcher(input, { ...init, signal })
  }
  finally {
    settled = true
    clearTimeout(timer)
  }
}
