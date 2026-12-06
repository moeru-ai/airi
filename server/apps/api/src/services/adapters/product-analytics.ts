/**
 * One confirmed product fact, with browser identity for PostHog attribution.
 *
 * The browser sends its PostHog identity in request headers at checkout.
 */
export interface ProductCaptureInput {
  userId: string
  event: string
  properties: Record<string, unknown>
  /** PostHog distinct id of the browser before the user signed in. */
  posthogDistinctId?: string
  /** PostHog session id of the browser visit that started this fact. */
  posthogSessionId?: string
  /** Stable source event id. A sink can derive an idempotent event id from it. */
  eventId?: string
}

/** External delivery boundary for confirmed product facts. */
export interface ProductAnalyticsSink {
  capture: (input: ProductCaptureInput) => Promise<void>
}
