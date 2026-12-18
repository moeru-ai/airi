import type { Context } from 'hono'

import type { RateLimitMetrics } from './otel'
import type { HonoEnv } from './routes'

import { Buffer } from 'node:buffer'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

import { getConnInfo } from '@hono/node-server/conninfo'
import { createTooManyRequestsError } from '@proj-airi/backend-shared/http'
import { rateLimiter as createRateLimiter } from 'hono-rate-limiter'

const SESSION_COOKIE_NAMES = [
  '__Secure-better-auth.session_token',
  'better-auth.session_token',
] as const

interface RateLimitOptions {
  /** Max requests allowed within the window */
  max: number
  /** Window size in seconds */
  windowSec: number
  /** Key generator: extracts a unique identifier from the request */
  keyGenerator?: (c: Context<HonoEnv>) => string
  /** Optional override for the key_type metric label */
  keyType?: 'user' | 'ip'
  /**
   * Reverse proxy whose client-address header is safe to use. The caller must
   * select this only when the deployment guarantees that the named proxy owns
   * and overwrites that header before the request reaches the application.
   */
  trustedProxy?: 'railway'
  /**
   * Optional metrics handle. When provided, blocked requests increment
   * `airi_rate_limit_blocked_total{route, key_type, limit}`.
   * `key_type` reflects whether the limiter keyed off authenticated user id
   * or remote IP — important for distinguishing logged-in abuse from
   * anonymous scraping.
   */
  metrics?: RateLimitMetrics | null
  /**
   * Stable label for the route this limiter guards (e.g. `auth.api`,
   * `openai.completions`, `stripe.checkout`). Avoids high-cardinality URL
   * paths in metric labels.
   */
  routeLabel?: string
}

/**
 * Rate limiter middleware powered by hono-rate-limiter.
 * Uses in-memory store by default (single-instance).
 */
export function rateLimiter(opts: RateLimitOptions) {
  const keyGen = opts.keyGenerator
    ?? ((c) => {
      const userId = c.get('user')?.id
      if (userId)
        return userId

      const trustedProxyAddress = getTrustedProxyClientAddress(c, opts.trustedProxy)
      if (trustedProxyAddress)
        return trustedProxyAddress

      // app.request() and fetch-style deployments have no Node incoming
      // socket. Keep them in one bucket instead of trusting client headers.
      try {
        const info = getConnInfo(c)
        return info.remote?.address ?? 'anonymous'
      }
      catch {
        return 'anonymous'
      }
    })

  return createRateLimiter<HonoEnv>({
    windowMs: opts.windowSec * 1000,
    limit: opts.max,
    // NOTICE: draft-6 keeps the widely supported RateLimit-* header set.
    // Later drafts use combined formats that existing clients may not parse.
    standardHeaders: 'draft-6',
    keyGenerator: keyGen,
    handler: (c) => {
      // Record the block before producing the response so later response
      // changes cannot remove the metric.
      const keyType = opts.keyType ?? (c.get('user')?.id ? 'user' : 'ip')
      opts.metrics?.blocked.add(1, {
        route: opts.routeLabel ?? 'unknown',
        key_type: keyType,
        limit: String(opts.max),
      })
      throw createTooManyRequestsError()
    },
  })
}

/**
 * Verifies the Better Auth HMAC-SHA256 session cookie signature in memory and
 * returns a stable hashed rate-limit bucket key for that session.
 *
 * Forged or malformed cookies return `null` so they fall back to IP-based limiting.
 */
export function extractVerifiedSessionRateLimitKey(
  cookieHeader: string | undefined,
  secret: string | undefined,
): string | null {
  if (!cookieHeader || !secret)
    return null

  const cookies = new Map<string, string>()
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0)
      continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name && !cookies.has(name))
      cookies.set(name, value)
  }

  for (const name of SESSION_COOKIE_NAMES) {
    const raw = cookies.get(name)
    if (!raw)
      continue

    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    }
    catch {
      continue
    }

    const dotIndex = decoded.lastIndexOf('.')
    if (dotIndex <= 0)
      continue

    const token = decoded.slice(0, dotIndex)
    const base64Signature = decoded.slice(dotIndex + 1)
    if (base64Signature.length !== 44 || !base64Signature.endsWith('='))
      continue

    const expected = createHmac('sha256', secret).update(token).digest()
    const actual = Buffer.from(base64Signature, 'base64')
    if (actual.length === expected.length && timingSafeEqual(actual, expected))
      return `session:${createHash('sha256').update(token).digest('hex')}`
  }

  return null
}

/**
 * Uses Railway's canonical client address only after the deployment explicitly
 * opts into that trust boundary. Proxy transport details do not affect it.
 */
function getTrustedProxyClientAddress(c: Context<HonoEnv>, trustedProxy: RateLimitOptions['trustedProxy']): string | undefined {
  if (trustedProxy !== 'railway')
    return undefined

  const clientAddress = c.req.header('x-real-ip')?.trim()
  if (!clientAddress || isIP(clientAddress) === 0)
    return undefined

  return clientAddress
}
