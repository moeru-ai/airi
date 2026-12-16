import type { InferOutput } from 'valibot'

import { createBadGatewayError, createServiceUnavailableError } from '@proj-airi/backend-shared/http'
import { array, boolean, nullable, number, object, optional, safeParse, string } from 'valibot'

const REQUEST_TIMEOUT_MS = 5_000

/** The largest page that the API returns. A customer has a few subscriptions, so one page is the usual case. */
const PAGE_LIMIT = 100

/** Maximum pages read when listing project entitlements. */
const MAX_ENTITLEMENT_PAGES = 10

/** Project configuration has a 60 req/min rate limit, so entitlement-product mappings are cached briefly. */
const ENTITLEMENT_PRODUCTS_CACHE_TTL_MS = 60_000

const subscriptionSchema = object({
  /**
   * `production` or `sandbox`. A deployment grants only the subscriptions of its own environment.
   * See `countsFor`.
   */
  environment: string(),
  /**
   * RevenueCat's own product id. `GET /products/{id}` gives the store identifier.
   * Null for a promotional subscription, which a person grants and no store sells.
   */
  product_id: nullable(string()),
  status: string(),
  auto_renewal_status: string(),
  /** True while the customer has the entitlements of this subscription, grace period included. */
  gives_access: boolean(),
  /** Start of the current billing period, in milliseconds. */
  current_period_starts_at: number(),
  /** End of the current billing period, in milliseconds. Null for a subscription without an end. */
  current_period_ends_at: nullable(number()),
  entitlements: object({
    items: array(object({ id: string(), lookup_key: string() })),
  }),
})

const subscriptionListSchema = object({
  items: array(subscriptionSchema),
  next_page: nullable(string()),
})

const activeEntitlementListSchema = object({
  items: array(object({
    entitlement_id: string(),
    /** End of access in milliseconds. Null means no expiry. */
    expires_at: nullable(number()),
  })),
})

const productSchema = object({ store_identifier: string() })

const entitlementProductItemSchema = object({
  store_identifier: string(),
  state: optional(string()),
})

const entitlementProductPageSchema = object({
  items: array(entitlementProductItemSchema),
  next_page: optional(nullable(string())),
})

const entitlementProductsListSchema = object({
  items: array(object({
    lookup_key: string(),
    state: optional(string()),
    products: optional(entitlementProductPageSchema),
  })),
  next_page: nullable(string()),
})

/** One RevenueCat entitlement with the active store product identifiers attached to it. */
export interface EntitlementProducts {
  /** The entitlement lookup key, for example `airi_go`. */
  lookupKey: string
  /** True when the entitlement is archived (`state` is not `active`). */
  archived: boolean
  /** Active store product identifiers attached to this entitlement. */
  productIds: string[]
}

type Subscription = InferOutput<typeof subscriptionSchema>

/** One entitlement that the customer has now. */
export interface SubscriberEntitlement {
  /** The entitlement lookup key, for example `airi_go`. */
  entitlementId: string
  /**
   * The store product identifier of the subscription that grants it.
   * Null for a promotional subscription, which an operator grants for one entitlement without a product.
   */
  productId: string | null
  /** Start of the current billing period. */
  purchasedAt: Date
  /** The end of access, grace period included. Null means no expiry. */
  accessUntil: Date | null
}

/**
 * A subscription in one of these states is over or was never paid. The store does not charge it.
 * `unknown` is not here: RevenueCat cannot tell the access, and the renewal status then decides.
 */
const ENDED_STATUSES = new Set(['expired', 'incomplete'])

/**
 * The store can charge this subscription again.
 * `in_billing_retry` is included: the subscription gives no access, but a recovered payment charges the customer.
 */
function canCharge(subscription: Subscription): boolean {
  return !ENDED_STATUSES.has(subscription.status) && subscription.auto_renewal_status !== 'will_not_renew'
}

/**
 * Reads a customer's subscriptions and entitlements from the RevenueCat REST API v2.
 * RevenueCat owns this state. The caller does not cache it.
 */
export function createRevenuecatSubscriberClient(input: {
  /** API v2 secret key with read access to customer information and project configuration. */
  apiKey: string | null
  projectId: string | null
  /** The store environment whose subscriptions this deployment grants. */
  environment: 'production' | 'sandbox'
  /** Dedicated test accounts whose sandbox subscriptions a production deployment also grants. */
  sandboxUserIds: readonly string[]
  /**
   * True when this deployment receives RevenueCat webhooks, so it sells subscriptions.
   * A missing configuration is then an error, not a deployment without subscriptions.
   */
  sellsSubscriptions: boolean
  fetch?: typeof globalThis.fetch
  now?: () => number
}) {
  const fetchImpl = input.fetch ?? globalThis.fetch
  const nowImpl = input.now ?? Date.now
  const configured = Boolean(input.apiKey && input.projectId)
  const sandboxUserIds = new Set(input.sandboxUserIds)
  let cachedEntitlementProducts: { items: EntitlementProducts[], fetchedAt: number } | null = null
  let inFlightEntitlementProducts: Promise<EntitlementProducts[]> | null = null

  /**
   * Whether a subscription of this environment can grant the user anything here.
   * Sandbox subscriptions are test purchases. A production deployment grants them only to listed test accounts.
   * The webhook also uses it, so a sandbox renewal does not notify a production user.
   */
  function countsFor(userId: string, environment: string): boolean {
    return environment === input.environment || (environment === 'sandbox' && sandboxUserIds.has(userId))
  }

  /** Reads one resource. Returns null for 404, which is a customer that RevenueCat does not know. */
  async function read(url: string): Promise<unknown> {
    let response: Response
    try {
      response = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    }
    catch {
      throw createBadGatewayError('RevenueCat subscriber request failed')
    }

    if (response.status === 404)
      return null
    if (!response.ok)
      throw createBadGatewayError('RevenueCat subscriber request failed', { lastStatusCode: response.status })

    try {
      return await response.json()
    }
    catch {
      throw createBadGatewayError('RevenueCat subscriber response is invalid')
    }
  }

  function projectUrl(path: string): string {
    return `https://api.revenuecat.com/v2/projects/${encodeURIComponent(input.projectId!)}${path}`
  }

  /** Every subscription of the customer, over all pages. A user who never opened a checkout has none. */
  async function fetchSubscriptions(userId: string): Promise<Subscription[]> {
    const subscriptions: Subscription[] = []
    let url: string | null = projectUrl(`/customers/${encodeURIComponent(userId)}/subscriptions?limit=${PAGE_LIMIT}`)
    while (url !== null) {
      const body = await read(url)
      if (body === null)
        return subscriptions
      const parsed = safeParse(subscriptionListSchema, body)
      if (!parsed.success)
        throw createBadGatewayError('RevenueCat subscriber response is invalid')
      subscriptions.push(...parsed.output.items)
      // The API returned an absolute URL in a real response. Its reference shows a path, so both resolve here.
      url = parsed.output.next_page === null ? null : new URL(parsed.output.next_page, url).toString()
    }
    return subscriptions
  }

  /**
   * The entitlements that the customer has now, each with the subscription that grants it.
   * The subscription gives the product and the billing period start. The active entitlement gives the end of access.
   * When two subscriptions grant one entitlement, the later period start is used.
   * A subscription of another environment grants nothing. See {@link countsFor}.
   */
  async function fetchEntitlements(userId: string): Promise<SubscriberEntitlement[]> {
    if (!configured)
      throw createServiceUnavailableError('RevenueCat is not configured', 'REVENUECAT_NOT_CONFIGURED')

    const withAccess = (await fetchSubscriptions(userId)).filter(subscription => subscription.gives_access)
    const granting = withAccess
      .filter(subscription => countsFor(userId, subscription.environment))
      .sort((left, right) => right.current_period_starts_at - left.current_period_starts_at)
    // The active entitlement list ignores the environment filter. Its end of access can come from an
    // excluded sandbox subscription, so such an entitlement ends with the period of its own subscription.
    const sharedWithExcluded = new Set(withAccess
      .filter(subscription => !countsFor(userId, subscription.environment))
      .flatMap(subscription => subscription.entitlements.items.map(item => item.id)))
    if (granting.length === 0)
      return []

    const active = safeParse(activeEntitlementListSchema, await read(projectUrl(`/customers/${encodeURIComponent(userId)}/active_entitlements?limit=${PAGE_LIMIT}`)))
    if (!active.success)
      throw createBadGatewayError('RevenueCat subscriber response is invalid')
    const accessUntil = new Map(active.output.items.map(item => [item.entitlement_id, item.expires_at]))

    const entitlements: SubscriberEntitlement[] = []
    const seen = new Set<string>()
    for (const subscription of granting) {
      const granted = subscription.entitlements.items.filter(item => accessUntil.has(item.id) && !seen.has(item.id))
      if (granted.length === 0)
        continue
      // A promotional subscription has no product. The entitlement alone names the Capacitor.
      let productId: string | null = null
      if (subscription.product_id !== null) {
        const product = safeParse(productSchema, await read(projectUrl(`/products/${encodeURIComponent(subscription.product_id)}`)))
        if (!product.success)
          throw createBadGatewayError('RevenueCat subscriber response is invalid')
        productId = product.output.store_identifier
      }
      for (const item of granted) {
        seen.add(item.id)
        const expiresAt = sharedWithExcluded.has(item.id) ? subscription.current_period_ends_at : accessUntil.get(item.id)!
        entitlements.push({
          entitlementId: item.lookup_key,
          productId,
          purchasedAt: new Date(subscription.current_period_starts_at),
          accessUntil: expiresAt === null ? null : new Date(expiresAt),
        })
      }
    }
    return entitlements
  }

  /**
   * Tells whether the store can charge the customer again.
   * RevenueCat reports the status and the renewal status of each subscription, so nothing is inferred from dates.
   * A cancelled subscription keeps its access until the period ends, and it does not count.
   * A subscription of another environment does not count, so a sandbox purchase cannot block a deletion.
   *
   * Without a configuration the answer is no for a deployment that sells no subscriptions.
   * A deployment that sells them fails, because its subscriptions cannot be read.
   */
  async function hasRenewingSubscription(userId: string): Promise<boolean> {
    if (!configured) {
      if (input.sellsSubscriptions)
        throw createServiceUnavailableError('RevenueCat is not configured', 'REVENUECAT_NOT_CONFIGURED')
      return false
    }

    return (await fetchSubscriptions(userId)).some(subscription => countsFor(userId, subscription.environment) && canCharge(subscription))
  }

  /**
   * Lists every entitlement in the project with its active attached store product identifiers.
   * Cached briefly and coalesced across concurrent callers so catalog reads stay well within
   * RevenueCat's project configuration rate limit.
   * Returns an empty list when RevenueCat is not configured.
   */
  async function fetchEntitlementProducts(): Promise<EntitlementProducts[]> {
    if (!configured)
      return []

    const now = nowImpl()
    if (cachedEntitlementProducts && now - cachedEntitlementProducts.fetchedAt < ENTITLEMENT_PRODUCTS_CACHE_TTL_MS)
      return cachedEntitlementProducts.items

    if (inFlightEntitlementProducts)
      return inFlightEntitlementProducts

    const refresh = (async (): Promise<EntitlementProducts[]> => {
      const items: EntitlementProducts[] = []
      let url: string | null = projectUrl(`/entitlements?limit=${PAGE_LIMIT}&expand=items.product`)
      for (let page = 0; url !== null && page < MAX_ENTITLEMENT_PAGES; page++) {
        const body = await read(url)
        if (body === null)
          break
        const parsed = safeParse(entitlementProductsListSchema, body)
        if (!parsed.success)
          throw createBadGatewayError('RevenueCat entitlement response is invalid')
        for (const entitlement of parsed.output.items) {
          const productIds: string[] = []
          let productPage = entitlement.products ?? null
          let productPageUrl: string | null = url
          for (let prodPage = 0; productPage !== null && prodPage < MAX_ENTITLEMENT_PAGES; prodPage++) {
            for (const product of productPage.items) {
              if (product.state == null || product.state === 'active')
                productIds.push(product.store_identifier)
            }
            const nextProductPage = productPage.next_page ?? null
            if (nextProductPage === null)
              break
            productPageUrl = new URL(nextProductPage, productPageUrl!).toString()
            const nextBody = await read(productPageUrl)
            if (nextBody === null)
              break
            const nextParsed = safeParse(entitlementProductPageSchema, nextBody)
            if (!nextParsed.success)
              throw createBadGatewayError('RevenueCat entitlement product response is invalid')
            productPage = nextParsed.output
          }
          items.push({
            lookupKey: entitlement.lookup_key,
            archived: entitlement.state != null && entitlement.state !== 'active',
            productIds,
          })
        }
        url = parsed.output.next_page === null ? null : new URL(parsed.output.next_page, url).toString()
      }

      cachedEntitlementProducts = { items, fetchedAt: nowImpl() }
      return items
    })()

    inFlightEntitlementProducts = refresh
    try {
      return await refresh
    }
    finally {
      inFlightEntitlementProducts = null
    }
  }

  return { countsFor, fetchEntitlements, fetchEntitlementProducts, hasRenewingSubscription }
}

export type RevenuecatSubscriberClient = ReturnType<typeof createRevenuecatSubscriberClient>
