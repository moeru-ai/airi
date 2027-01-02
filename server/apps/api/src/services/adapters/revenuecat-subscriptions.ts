import type { BillingService, CapacitorPeriod } from '../domain/billing/billing-service'
import type { ConfigDefinitions, ConfigKVService } from './config-kv'
import type { RevenuecatSubscriberClient, SubscriberEntitlement } from './revenuecat-subscriber'

import { useLogger } from '@guiiai/logg'

const logger = useLogger('revenuecat-subscriptions')

/** Configured Capacitor quotas and refill intervals for the client's package cards. */
export interface CapacitorCatalog {
  capacitors: { productId: string, quota: number }[]
  /** Null means that the Capacitor refills at each renewal. */
  resetInterval: NonNullable<ConfigDefinitions['CAPACITOR_RESET_INTERVAL']> | null
}

/**
 * The Capacitor quota of one entitlement, or null when it grants no Capacitor.
 * A mapped store product uses its own quota, if the product grants this entitlement.
 * Any other subscription uses the plan quota: the one quota that the mapped products of its entitlement share.
 * This covers promotional grants, which have no product, and store products outside the map,
 * for example a yearly or replaced product of the same plan.
 * When the mapped products of the plan have different quotas, or none is mapped, it grants none.
 */
export function capacitorQuota(
  capacitors: NonNullable<ConfigDefinitions['REVENUECAT_CAPACITORS']>,
  entitlement: Pick<SubscriberEntitlement, 'entitlementId' | 'productId'>,
): number | null {
  const capacitor = entitlement.productId === null ? undefined : capacitors[entitlement.productId]
  if (capacitor)
    return capacitor.entitlementId === entitlement.entitlementId ? capacitor.quota : null
  const quotas = new Set(Object.values(capacitors)
    .filter(capacitor => capacitor.entitlementId === entitlement.entitlementId)
    .map(capacitor => capacitor.quota))
  return quotas.size === 1 ? [...quotas][0]! : null
}

/**
 * Copies the capacitor period that RevenueCat reports into the capacitor bucket of the Flux wallet.
 * It reads the customer's current entitlements. It does not read webhook
 * event types, so event order and repeated deliveries do not change the result.
 *
 * When `CAPACITOR_PLAN_QUOTAS` is configured (non-empty), plan quotas come directly from it and
 * sellable store products are derived from RevenueCat entitlements. Otherwise it falls back to
 * legacy `REVENUECAT_CAPACITORS`.
 */
export function createRevenuecatSubscriptionSync(
  billing: Pick<BillingService, 'syncCapacitor'>,
  configKV: ConfigKVService,
  subscriber: Pick<RevenuecatSubscriberClient, 'fetchEntitlements'>
    & Partial<Pick<RevenuecatSubscriberClient, 'fetchEntitlementProducts'>>,
) {
  async function loadQuotaConfig() {
    // NOTICE: Temporary zero-downtime migration fallback to legacy `REVENUECAT_CAPACITORS`.
    // Remove this fallback, `capacitorQuota()`, and the `REVENUECAT_CAPACITORS` schema once
    // production ConfigKV has migrated to `CAPACITOR_PLAN_QUOTAS` and `REVENUECAT_CAPACITORS` is deleted.
    const [planQuotas, legacyCapacitors] = await Promise.all([
      configKV.getOptional('CAPACITOR_PLAN_QUOTAS'),
      configKV.getOptional('REVENUECAT_CAPACITORS'),
    ])
    const hasPlanQuotas = Boolean(planQuotas && Object.keys(planQuotas).length > 0)
    const hasLegacyCapacitors = Boolean(legacyCapacitors && Object.keys(legacyCapacitors).length > 0)
    return {
      planQuotas: hasPlanQuotas ? planQuotas! : null,
      legacyCapacitors: hasLegacyCapacitors ? legacyCapacitors! : null,
    }
  }

  async function reconcile(userId: string): Promise<void> {
    const { planQuotas, legacyCapacitors } = await loadQuotaConfig()
    // Capacitors are not sold when neither config is set. The wallet stays as it is.
    // A sync with no configured plans would expire every active Capacitor.
    if (!planQuotas && !legacyCapacitors)
      return

    const period = await billing.syncCapacitor(userId, async (): Promise<CapacitorPeriod | null> => {
      const now = new Date()
      // The latest purchase wins when two capacitors are active, so an upgrade
      // replaces the old capacitor. Capacitors without an expiry are not sold.
      const [current] = (await subscriber.fetchEntitlements(userId))
        .filter(item => item.accessUntil != null && item.accessUntil > now)
        .flatMap((item) => {
          // NOTICE: Remove legacy `capacitorQuota(legacyCapacitors!, item)` branch when `REVENUECAT_CAPACITORS` is retired.
          const quota = planQuotas
            ? (planQuotas[item.entitlementId] ?? null)
            : capacitorQuota(legacyCapacitors!, item)
          return quota === null ? [] : [{ ...item, quota }]
        })
        .sort((left, right) => right.purchasedAt.getTime() - left.purchasedAt.getTime() || right.quota - left.quota)
      if (!current)
        return null

      return {
        quota: current.quota,
        periodStart: current.purchasedAt,
        expiresAt: current.accessUntil!,
      }
    })
    // The result tells an operator whether a paid customer got a Capacitor.
    logger.withFields({ userId, quota: period?.quota ?? null, expiresAt: period?.expiresAt.toISOString() ?? null }).log('Capacitor Flux reconciled')
  }

  async function resolveCatalogEntries(): Promise<{ productId: string, quota: number }[]> {
    const { planQuotas, legacyCapacitors } = await loadQuotaConfig()
    if (planQuotas) {
      if (!subscriber.fetchEntitlementProducts)
        return []
      const entitlements = await subscriber.fetchEntitlementProducts()
      const byProduct = new Map<string, number>()
      for (const entitlement of entitlements) {
        if (entitlement.archived)
          continue
        const quota = planQuotas[entitlement.lookupKey]
        if (quota == null)
          continue
        for (const productId of entitlement.productIds) {
          const existing = byProduct.get(productId)
          if (existing == null || quota > existing)
            byProduct.set(productId, quota)
        }
      }
      return [...byProduct.entries()].map(([productId, quota]) => ({ productId, quota }))
    }
    // NOTICE: Temporary fallback while `REVENUECAT_CAPACITORS` is still populated in production ConfigKV.
    // Remove once `CAPACITOR_PLAN_QUOTAS` is written and `REVENUECAT_CAPACITORS` is deleted.
    if (legacyCapacitors)
      return Object.entries(legacyCapacitors).map(([productId, capacitor]) => ({ productId, quota: capacitor.quota }))
    return []
  }

  /** The configured product ids that grant Capacitor Flux. */
  async function listProductIds(): Promise<string[]> {
    return (await resolveCatalogEntries()).map(entry => entry.productId)
  }

  /**
   * Returns the configured Capacitors for the client to sell and describe.
   * When CAPACITOR_PLAN_QUOTAS is configured, product-to-entitlement ownership comes from RevenueCat
   * and quotas come from CAPACITOR_PLAN_QUOTAS. Otherwise falls back to legacy REVENUECAT_CAPACITORS.
   */
  async function listCapacitors(): Promise<CapacitorCatalog> {
    const [capacitors, resetInterval] = await Promise.all([
      resolveCatalogEntries(),
      configKV.getOptional('CAPACITOR_RESET_INTERVAL'),
    ])
    return {
      capacitors,
      resetInterval: resetInterval ?? null,
    }
  }

  return { reconcile, listProductIds, listCapacitors }
}

export type RevenuecatSubscriptionSync = ReturnType<typeof createRevenuecatSubscriptionSync>
