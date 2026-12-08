import type { Database } from '../../../libs/db'
import type { ConfigKVService } from '../../../services/adapters/config-kv'
import type { PaymentService } from '../../../services/domain/payment'
import type { ProductEventService } from '../../../services/domain/product-events'
import type { Verifier } from '../verifier'

import { NotificationTypeV2 } from '@apple/app-store-server-library'
import { useLogger } from '@guiiai/logg'
import { createBadRequestError } from '@proj-airi/backend-shared/http'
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

const NotificationBodySchema = object({
  signedPayload: pipe(string(), minLength(1, 'signedPayload is required')),
})

/**
 * Verifies an App Store Server Notifications V2 payload.
 * Only `ONE_TIME_CHARGE` grants. Other types and unknown tokens ack 200 and stop.
 */
export function createNotificationsOperation(
  payment: PaymentService,
  db: Database,
  verifier: Verifier | null,
  configKV: ConfigKVService,
  sandboxUserIds: readonly string[] = [],
  productEventService: Pick<ProductEventService, 'track'> | null = null,
) {
  return async (body: unknown): Promise<{ received: true }> => {
    const apple = requireVerifier(verifier)

    const parsed = safeParse(NotificationBodySchema, body)
    if (!parsed.success)
      throw createBadRequestError('Invalid notification body', 'INVALID_REQUEST', parsed.issues)

    const notification = await apple.verifyNotification(parsed.output.signedPayload)
    if (notification.notificationType !== NotificationTypeV2.ONE_TIME_CHARGE) {
      logger.withFields({ notificationType: notification.notificationType }).log('Ignoring Apple IAP notification')
      return { received: true }
    }

    const signedTransaction = notification.data?.signedTransactionInfo
    if (!signedTransaction) {
      logger.warn('ONE_TIME_CHARGE notification missing signedTransactionInfo')
      return { received: true }
    }

    const payload = await apple.verifyTransaction(signedTransaction)
    if (payload.bundleId !== notification.data?.bundleId || payload.environment !== notification.data?.environment)
      throw createBadRequestError('Notification transaction identity mismatch', 'NOTIFICATION_TRANSACTION_MISMATCH')

    const grantable = grantableConsumableTransaction(payload)
    if (!grantable.ok) {
      logger.withFields({
        transactionId: payload.transactionId,
        code: grantable.code,
      }).warn('ONE_TIME_CHARGE transaction ignored')
      return { received: true }
    }

    const fields = grantable.fields

    // Unknown token: 200 and no grant. A 5xx would make Apple retry forever.
    const account = await findLiveAccount(db, { token: fields.appAccountToken })
    if (!account) {
      logger.withFields({ transactionId: fields.transactionId }).warn('ONE_TIME_CHARGE token is unknown')
      return { received: true }
    }

    if (!canCreditTransaction(payload, account.userId, sandboxUserIds)) {
      logger.withField('transactionId', fields.transactionId).warn('Sandbox account is not allowed')
      return { received: true }
    }

    const pack = await resolveAppleIapPack(configKV, fields.productId)
    if (!pack) {
      logger.withFields({
        transactionId: fields.transactionId,
        productId: fields.productId,
      }).warn('ONE_TIME_CHARGE product is unknown')
      return { received: true }
    }

    const result = await payment.settle(evidenceReceiptFromTransaction(payload, fields, account.userId, pack))
    if (result.applied) {
      const currency = payload.currency ? payload.currency.toLowerCase() : null
      const amountTotal = currency && payload.price != null && Number.isFinite(payload.price)
        ? milliToMinorCurrencyUnit(payload.price, currency)
        : null
      void productEventService?.track({
        userId: account.userId,
        feature: 'billing',
        action: 'payment_completed',
        status: 'succeeded',
        source: 'apple_iap.notifications',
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
      userId: account.userId,
      transactionId: fields.transactionId,
      productId: fields.productId,
      applied: result.applied,
      balanceAfter: result.applied ? result.balanceAfter : undefined,
    }).log('Processed Apple IAP pack transaction')
    return { received: true }
  }
}
