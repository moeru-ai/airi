/** Time that an AIRI API request waits for the response headers. */
export const DEFAULT_RESPONSE_TIMEOUT_MS = 15_000

/**
 * Time that an official generation request (chat, speech, transcription) waits for the response headers.
 * The API tries LLM upstreams for up to 60 s before it answers. This value adds a margin.
 */
export const GENERATION_RESPONSE_TIMEOUT_MS = 75_000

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
 * Returns:
 * - The response. The limit ends when the headers arrive, so a streamed body can last longer.
 *   On timeout, the promise rejects with a `TimeoutError` `DOMException`.
 */
export async function fetchWithResponseTimeout(
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number | null,
): Promise<Response> {
  if (timeoutMs === null)
    return await fetcher(input, init)

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`No response within ${timeoutMs} ms`, 'TimeoutError'))
  }, timeoutMs)
  // `init.signal` replaces the signal of a Request input, as fetch does. Keep the caller's signal in both cases.
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal

  try {
    return await fetcher(input, { ...init, signal })
  }
  finally {
    clearTimeout(timer)
  }
}
