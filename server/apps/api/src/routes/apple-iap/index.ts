import type { Database } from '../../libs/db'
import type { RateLimitMetrics } from '../../otel'
import type { ConfigKVService } from '../../services/adapters/config-kv'
import type { PaymentService } from '../../services/domain/payment'
import type { ProductEventService } from '../../services/domain/product-events'
import type { HonoEnv } from '../../types/hono'
import type { Verifier } from './verifier'

import { ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'

import { authGuard } from '../../middlewares/auth'
import { rateLimiter } from '../../middlewares/rate-limit'
import { createAccountTokenOperation } from './operations/account-token'
import { createNotificationsOperation } from './operations/notifications'
import { createTransactionsOperation } from './operations/transactions'

/**
 * Device JWS and Notifications V2 both map onto Payment CORE `settle`.
 *
 * Native finish policy:
 * - 2xx / 400: client finishes the StoreKit transaction.
 * - 403 / 5xx: client keeps the transaction unfinished.
 */
export function createAppleIapRoutes(
  payment: PaymentService,
  db: Database,
  verifier: Verifier | null,
  configKV: ConfigKVService,
  rateLimitMetrics?: RateLimitMetrics | null,
  sandboxUserIds: readonly string[] = [],
  productEventService: Pick<ProductEventService, 'track'> | null = null,
) {
  const accountToken = createAccountTokenOperation(db, verifier)
  const transactions = createTransactionsOperation(payment, db, verifier, configKV, sandboxUserIds, productEventService)
  const notifications = createNotificationsOperation(payment, db, verifier, configKV, sandboxUserIds, productEventService)

  return new Hono<HonoEnv>()
    .post(
      '/account-token',
      authGuard,
      rateLimiter({ max: 10, windowSec: 60, metrics: rateLimitMetrics, routeLabel: 'apple-iap.account-token' }),
      async (c) => {
        return ok(c, await accountToken(c.get('user')!.id))
      },
    )
    .post(
      '/transactions',
      authGuard,
      rateLimiter({ max: 10, windowSec: 60, metrics: rateLimitMetrics, routeLabel: 'apple-iap.transactions' }),
      async (c) => {
        const body = await c.req.json().catch(() => null)
        return ok(c, await transactions(c.get('user')!.id, body))
      },
    )
    .post(
      '/notifications',
      async (c) => {
        const body = await c.req.json().catch(() => null)
        // eslint-disable-next-line no-restricted-syntax -- Apple owns the App Store Server Notifications response.
        return c.json(await notifications(body))
      },
    )
}
