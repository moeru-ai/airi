import type { Database } from '../../../libs/db'
import type { ConfigKVService } from '../../../services/adapters/config-kv'
import type { PaymentService } from '../../../services/domain/payment'
import type { ProductEventService } from '../../../services/domain/product-events'
import type { Verifier } from '../verifier'

import { useLogger } from '@guiiai/logg'
import { createBadRequestError, createForbiddenError } from '@proj-airi/backend-shared/http'
import { minLength, object, pipe, safeParse, string } from 'valibot'

import { milliToMinorCurrencyUnit } from '../../../services/domain/product-events'
import {
  APPLE_IAP_PROCESSOR,
  canCreditTransaction,
  evidenceReceiptFromTransaction,
  findLiveAccount,
  grantableConsumableTransaction,
  resolveAppleIapPack,
} from '../evidence'
import { requireVerifier } from '../verifier'

const logger = useLogger('apple-iap')

const SubmitTransactionBodySchema = object({
  signedTransaction: pipe(string(), minLength(1, 'signedTransaction is required')),
})

/**
 * Verifies a StoreKit 2 JWS from the device, then Payment CORE `settle`.
 * Mismatched `appAccountToken` is 403 so the client retries later.
 */
export function createTransactionsOperation(
  payment: PaymentService,
  db: Database,
  verifier: Verifier | null,
  configKV: ConfigKVService,
  sandboxUserIds: readonly string[] = [],
  productEventService: Pick<ProductEventService, 'track'> | null = null,
) {
  return async (userId: string, body: unknown) => {
    const apple = requireVerifier(verifier)

    const parsed = safeParse(SubmitTransactionBodySchema, body)
    if (!parsed.success)
      throw createBadRequestError('Invalid transaction body', 'INVALID_REQUEST', parsed.issues)

    const payload = await apple.verifyTransaction(parsed.output.signedTransaction)
    const grantable = grantableConsumableTransaction(payload)
    if (!grantable.ok)
      throw createBadRequestError(grantable.message, grantable.code)

    const fields = grantable.fields
    const account = await findLiveAccount(db, { token: fields.appAccountToken })
    if (!account || account.userId !== userId)
      throw createForbiddenError('appAccountToken does not belong to the authenticated user')

    if (!canCreditTransaction(payload, userId, sandboxUserIds))
      throw createForbiddenError('Sandbox purchases require a dedicated test account')

    const pack = await resolveAppleIapPack(configKV, fields.productId)
    if (!pack) {
      throw createBadRequestError('Unknown product', 'UNKNOWN_PRODUCT', {
        processor: APPLE_IAP_PROCESSOR,
        productId: fields.productId,
      })
    }

    const result = await payment.settle(evidenceReceiptFromTransaction(payload, fields, userId, pack))
    if (result.applied) {
      const currency = payload.currency ? payload.currency.toLowerCase() : null
      const amountTotal = currency && payload.price != null && Number.isFinite(payload.price)
        ? milliToMinorCurrencyUnit(payload.price, currency)
        : null
      void productEventService?.track({
        userId,
        feature: 'billing',
        action: 'payment_completed',
        status: 'succeeded',
        source: 'apple_iap.transactions',
        eventId: `${APPLE_IAP_PROCESSOR}:${fields.transactionId}`,
        metadata: {
          processor: APPLE_IAP_PROCESSOR,
          billing_type: 'one_time',
          product_id: fields.productId,
          flux_amount: result.fluxAmount,
          ...(currency && { currency }),
          ...(amountTotal != null && { amount_total: amountTotal }),
        },
      })
    }
    logger.withFields({
      userId,
      transactionId: fields.transactionId,
      productId: fields.productId,
      applied: result.applied,
      balanceAfter: result.applied ? result.balanceAfter : undefined,
    }).log('Processed Apple IAP pack transaction')

    return {
      kind: 'pack' as const,
      applied: result.applied,
      transactionId: fields.transactionId,
      ...(result.applied ? { balanceAfter: result.balanceAfter } : {}),
    }
  }
}
