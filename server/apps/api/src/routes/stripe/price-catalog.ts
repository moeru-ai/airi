import type Redis from 'ioredis'
import type Stripe from 'stripe'

import type { StripeMembershipPlanConfig } from '../../services/adapters/config-kv/definitions'

import { useLogger } from '@guiiai/logg'

import { formatPrice } from '../../utils/format-price'
import { redisKeyFrom } from '../../utils/redis-keys'

const logger = useLogger('stripe')

const PRICES_CACHE_KEY = redisKeyFrom('stripe', 'prices')
const MEMBERSHIP_PRICES_CACHE_KEY = redisKeyFrom('stripe', 'membership-prices')
const PRICES_CACHE_TTL_SEC = 5 * 60

interface CachedCurrencyOption {
  unitAmount: number | null
}

export interface CachedPrice {
  id: string
  unitAmount: number | null
  currency: string
  product: string
  active: boolean
  metadata: Record<string, string>
  currencyOptions: Record<string, CachedCurrencyOption>
  recurringInterval?: string | null
  recurringIntervalCount?: number | null
  productName?: string | null
}

export interface StripePriceCatalog {
  getActivePrices: (productId: string) => Promise<CachedPrice[]>
  findActivePrice: (productId: string, stripePriceId: string) => Promise<CachedPrice | null>
  getPricesByIds?: (priceIds: string[]) => Promise<Record<string, CachedPrice>>
}

export interface StripePackage {
  stripePriceId: string
  label: string
  defaultCurrency: string
  currencies: Record<string, string>
  recommended: boolean
}

export interface StripeMembershipPlan {
  stripePriceId: string
  tier: string
  billingKind: 'subscription' | 'pass'
  quota: number
  durationDays: number | null
  recommended: boolean
  displayOrder: number
  defaultCurrency: string
  currencies: Record<string, string>
  unitAmounts: Record<string, number>
  recurringInterval: string | null
  copy: Record<string, { name?: string, benefit?: string }>
  fallbackName: string | null
}

export function createStripePriceCatalog(stripe: Stripe, redis: Redis): StripePriceCatalog {
  return {
    async getActivePrices(productId: string): Promise<CachedPrice[]> {
      const cached = await redis.get(PRICES_CACHE_KEY)
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { productId: string, prices: CachedPrice[] }
          if (parsed.productId === productId)
            return parsed.prices
        }
        catch { /* corrupted cache, refetch */ }
      }

      let result: Stripe.ApiList<Stripe.Price>
      try {
        result = await stripe.prices.list({ product: productId, active: true, expand: ['data.currency_options'] })
      }
      catch (err) {
        logger.withError(err).warn('Failed to fetch prices from Stripe')
        return []
      }

      const prices = result.data
        .sort((a, b) => (a.unit_amount ?? 0) - (b.unit_amount ?? 0))
        .map(toCachedPrice)

      await redis.set(PRICES_CACHE_KEY, JSON.stringify({ productId, prices }), 'EX', PRICES_CACHE_TTL_SEC)
      return prices
    },

    async findActivePrice(productId: string, stripePriceId: string): Promise<CachedPrice | null> {
      const cachedPrices = await this.getActivePrices(productId)
      const cached = cachedPrices.find(p => p.id === stripePriceId)
      if (cached)
        return cached

      let fetched: Stripe.Price
      try {
        fetched = await stripe.prices.retrieve(stripePriceId)
      }
      catch {
        return null
      }

      const fetchedProductId = typeof fetched.product === 'string' ? fetched.product : fetched.product.id
      if (!fetched.active || fetchedProductId !== productId)
        return null

      await redis.del(PRICES_CACHE_KEY)
      return toCachedPrice(fetched)
    },

    async getPricesByIds(priceIds: string[]): Promise<Record<string, CachedPrice>> {
      const uniqueIds = [...new Set(priceIds)].sort()
      if (uniqueIds.length === 0)
        return {}

      const fingerprint = uniqueIds.join(',')
      const cached = await redis.get(MEMBERSHIP_PRICES_CACHE_KEY)
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as { fingerprint: string, prices: Record<string, CachedPrice> }
          if (parsed.fingerprint === fingerprint)
            return parsed.prices
        }
        catch { /* corrupted cache, refetch */ }
      }

      const settled = await Promise.allSettled(
        uniqueIds.map(priceId => stripe.prices.retrieve(priceId, { expand: ['currency_options', 'product'] })),
      )
      const prices: Record<string, CachedPrice> = {}
      for (const [index, outcome] of settled.entries()) {
        if (outcome.status === 'fulfilled') {
          if (outcome.value.active)
            prices[outcome.value.id] = toCachedPrice(outcome.value)
        }
        else {
          logger.withError(outcome.reason).withFields({ stripePriceId: uniqueIds[index] }).warn('Failed to fetch membership price from Stripe')
        }
      }

      if (Object.keys(prices).length > 0)
        await redis.set(MEMBERSHIP_PRICES_CACHE_KEY, JSON.stringify({ fingerprint, prices }), 'EX', PRICES_CACHE_TTL_SEC)

      return prices
    },
  }
}

export async function listStripeMembershipPlans(
  catalog: StripePriceCatalog,
  plansConfig: Record<string, StripeMembershipPlanConfig>,
): Promise<StripeMembershipPlan[]> {
  const entries = Object.entries(plansConfig)
  if (entries.length === 0 || !catalog.getPricesByIds)
    return []

  const pricesById = await catalog.getPricesByIds(entries.map(([priceId]) => priceId))
  const plans: StripeMembershipPlan[] = []

  for (const [stripePriceId, config] of entries) {
    const price = pricesById[stripePriceId]
    if (!price || !price.active)
      continue
    if (config.billingKind === 'subscription' && !price.recurringInterval)
      continue
    if (config.billingKind === 'pass' && price.recurringInterval)
      continue

    const currencies: Record<string, string> = {
      [price.currency]: formatPrice(price.unitAmount, price.currency),
    }
    const unitAmounts: Record<string, number> = {}
    if (price.unitAmount != null)
      unitAmounts[price.currency] = price.unitAmount

    for (const [currency, option] of Object.entries(price.currencyOptions)) {
      currencies[currency] = formatPrice(option.unitAmount, currency)
      if (option.unitAmount != null)
        unitAmounts[currency] = option.unitAmount
    }

    plans.push({
      stripePriceId,
      tier: config.tier,
      billingKind: config.billingKind,
      quota: config.quota,
      durationDays: config.durationDays ?? null,
      recommended: config.recommended ?? false,
      displayOrder: config.displayOrder ?? 0,
      defaultCurrency: price.currency,
      currencies,
      unitAmounts,
      recurringInterval: price.recurringInterval ?? null,
      copy: config.copy ?? {},
      fallbackName: price.productName ?? null,
    })
  }

  plans.sort((left, right) => {
    if (left.displayOrder !== right.displayOrder)
      return left.displayOrder - right.displayOrder
    return left.quota - right.quota
  })

  return plans
}

export async function listStripePackages(catalog: StripePriceCatalog, productId: string): Promise<StripePackage[]> {
  const prices = await catalog.getActivePrices(productId)
  return prices.map((price) => {
    const currencies: Record<string, string> = {
      [price.currency]: formatPrice(price.unitAmount, price.currency),
    }
    for (const [currency, option] of Object.entries(price.currencyOptions))
      currencies[currency] = formatPrice(option.unitAmount, currency)

    return {
      stripePriceId: price.id,
      label: `${price.metadata.fluxAmount ?? '?'} Flux`,
      defaultCurrency: price.currency,
      currencies,
      recommended: price.metadata.recommended === 'true',
    }
  })
}

function toCachedPrice(price: Stripe.Price): CachedPrice {
  const productName = typeof price.product === 'object' && price.product && 'name' in price.product
    ? price.product.name
    : null
  return {
    id: price.id,
    unitAmount: price.unit_amount,
    currency: price.currency,
    product: typeof price.product === 'string' ? price.product : price.product.id,
    active: price.active,
    metadata: price.metadata,
    currencyOptions: Object.fromEntries(
      Object.entries(price.currency_options ?? {}).map(([currency, option]) => [currency, { unitAmount: option.unit_amount }]),
    ),
    recurringInterval: price.recurring?.interval ?? null,
    recurringIntervalCount: price.recurring?.interval_count ?? null,
    productName,
  }
}
