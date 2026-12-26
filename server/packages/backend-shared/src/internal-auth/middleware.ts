import type { MiddlewareHandler } from 'hono'

import type { InternalRequestVerifier } from './verifier'

export interface InternalAuthMiddlewareOptions {
  verifier: InternalRequestVerifier
  requiredScope: string
  /** Skips single-use `jti` replay tracking on idempotent read endpoints. */
  skipReplayCheck?: boolean
}

/**
 * Hono middleware that enforces zero-trust internal S2S authentication on a route.
 * Clones the raw request before reading its body so downstream JSON handlers still read the body normally.
 */
export function createInternalAuthMiddleware(options: InternalAuthMiddlewareOptions): MiddlewareHandler {
  return async (c, next) => {
    const rawBody = new Uint8Array(await c.req.raw.clone().arrayBuffer())
    await options.verifier.verifyRequest({
      headers: c.req.raw.headers,
      method: c.req.method,
      url: c.req.url,
      rawBody,
      requiredScope: options.requiredScope,
      skipReplayCheck: options.skipReplayCheck,
    })
    await next()
  }
}
