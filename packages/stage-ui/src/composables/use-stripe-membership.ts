import type { CapacitorResetInterval } from './use-subscription'

import { isStageTamagotchi } from '@proj-airi/stage-shared'
import { onScopeDispose, ref, watch } from 'vue'

import { client } from './api'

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

export interface CurrentStripeMembership {
  id: string
  source: 'stripe_subscription' | 'stripe_pass' | 'revenuecat' | 'admin_grant'
  sourceRef: string
  tier: string
  status: 'active' | 'canceled' | 'expired' | 'past_due'
  quota: number
  periodStart: string
  expiresAt: string
  willRenew: boolean
  cancelAtPeriodEnd: boolean
  stripePriceId: string | null
  stripeCustomerId: string | null
}

/**
 * Resolves localized plan name and benefit from ConfigKV `copy`, falling back
 * to English, the Stripe product name, and finally the tier label.
 */
export function resolveStripePlanCopy(
  plan: Pick<StripeMembershipPlan, 'copy' | 'fallbackName' | 'tier'>,
  locale: string,
): { name: string, benefit: string | null } {
  const exact = plan.copy[locale]
  const baseLang = locale.split('-')[0]
  const langMatch = exact ?? (baseLang ? plan.copy[baseLang] : undefined) ?? plan.copy.en
  return {
    name: langMatch?.name?.trim() || plan.fallbackName || plan.tier,
    benefit: langMatch?.benefit?.trim() || null,
  }
}

/**
 * Converts a Flux quota to an approximate character count for official TTS
 * (base rate ~10 Flux per 1,000 characters, i.e. 100 characters per Flux),
 * formatted compactly for the active locale.
 */
export function formatVoiceCharsEstimate(fluxQuota: number, locale: string): string {
  const chars = Math.max(0, Math.round(fluxQuota * 100))
  return new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(chars)
}

/**
 * Native Stripe Capacitor memberships (auto-renewing subscriptions and
 * one-time prepaid passes) plus Stripe Billing Portal access.
 */
export function useStripeMembership(options: {
  getUserId: () => string
  onChanged: () => Promise<unknown>
}) {
  const plans = ref<StripeMembershipPlan[]>([])
  const current = ref<CurrentStripeMembership | null>(null)
  const resetInterval = ref<CapacitorResetInterval>(null)
  const hasBillingPortal = ref(false)
  const purchasingPriceId = ref<string | null>(null)
  const portalLoading = ref(false)

  let identityVersion = 0

  function clearState() {
    identityVersion += 1
    plans.value = []
    current.value = null
    resetInterval.value = null
    hasBillingPortal.value = false
    purchasingPriceId.value = null
    portalLoading.value = false
  }

  watch(options.getUserId, clearState, { flush: 'sync' })
  onScopeDispose(clearState)

  function captureIdentity() {
    const userId = options.getUserId()
    const version = identityVersion
    return { userId, isCurrent: () => version === identityVersion && userId === options.getUserId() }
  }

  async function fetchMemberships(): Promise<boolean> {
    const identity = captureIdentity()
    if (!identity.userId)
      return false

    const res = await client.api.v1.stripe.memberships.$get().catch(() => null)
    if (!res?.ok || !identity.isCurrent())
      return false

    const data = await res.json().catch(() => null) as {
      plans?: StripeMembershipPlan[]
      current?: CurrentStripeMembership | null
      resetInterval?: CapacitorResetInterval
      hasBillingPortal?: boolean
    } | null

    if (!data || !Array.isArray(data.plans) || !identity.isCurrent())
      return false

    plans.value = data.plans
    current.value = data.current ?? null
    resetInterval.value = data.resetInterval ?? null
    hasBillingPortal.value = Boolean(data.hasBillingPortal)
    return data.plans.length > 0 || data.current != null
  }

  async function startCheckout(stripePriceId: string, currency?: string): Promise<void> {
    const identity = captureIdentity()
    if (!identity.userId)
      return

    purchasingPriceId.value = stripePriceId
    try {
      const res = await client.api.v1.stripe['membership-checkout'].$post({
        json: { stripePriceId, ...(currency ? { currency } : {}) },
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { message?: string }
        throw new Error(body.message || 'Failed to start checkout')
      }
      const data = await res.json() as { url?: string }
      if (!data.url)
        throw new Error('Checkout URL missing')

      if (isStageTamagotchi())
        window.open(data.url, '_blank')
      else
        window.location.href = data.url
    }
    finally {
      if (identity.isCurrent())
        purchasingPriceId.value = null
    }
  }

  async function openBillingPortal(): Promise<void> {
    const identity = captureIdentity()
    if (!identity.userId)
      return

    portalLoading.value = true
    try {
      const res = await client.api.v1.stripe.portal.$post()
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { message?: string }
        throw new Error(body.message || 'Failed to open billing portal')
      }
      const data = await res.json() as { url?: string }
      if (!data.url)
        throw new Error('Billing portal URL missing')

      window.open(data.url, '_blank', 'noopener')
    }
    finally {
      if (identity.isCurrent())
        portalLoading.value = false
    }
  }

  async function refreshAll(): Promise<void> {
    await fetchMemberships()
    await options.onChanged().catch(() => undefined)
  }

  return {
    plans,
    current,
    resetInterval,
    hasBillingPortal,
    purchasingPriceId,
    portalLoading,
    fetchMemberships,
    startCheckout,
    openBillingPortal,
    refreshAll,
  }
}
