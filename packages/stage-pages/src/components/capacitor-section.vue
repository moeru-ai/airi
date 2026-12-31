<script setup lang="ts">
import type { StripeMembershipPlan } from '@proj-airi/stage-ui/composables/use-stripe-membership'
import type { CapacitorPackage } from '@proj-airi/stage-ui/composables/use-subscription'

import type { CapacitorUsage } from './capacitor-usage'

import { isFluxPurchaseDisabled, isStageTamagotchi } from '@proj-airi/stage-shared'
import { client } from '@proj-airi/stage-ui/composables/api'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { formatVoiceCharsEstimate, resolveStripePlanCopy, useStripeMembership } from '@proj-airi/stage-ui/composables/use-stripe-membership'
import { useSubscription } from '@proj-airi/stage-ui/composables/use-subscription'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { Alert, Button, FieldCheckbox, SelectTab, Skeleton } from '@proj-airi/ui'
import { useEventListener } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { capacitorCurve, CURVE_FULL_Y, CURVE_HEIGHT, CURVE_WIDTH } from './capacitor-usage'

const { t, locale } = useI18n()
const offers = computed(() => ({
  none: t('settings.pages.capacitor.offer.none'),
  day: t('settings.pages.capacitor.offer.day'),
  week: t('settings.pages.capacitor.offer.week'),
  month: t('settings.pages.capacitor.offer.month'),
}))
const authStore = useAuthStore()
const { capacitorPercent, capacitorRechargesAt, fallbackToFlux } = storeToRefs(authStore)
const { trackPlanSelected, trackPricingViewed } = useAnalytics()

/** The funnel names this surface. The Flux page owns both the Capacitor and the Flux packages. */
const ENTRY_SURFACE = 'settings_flux'

const fluxPurchaseDisabled = isFluxPurchaseDisabled()

const subscription = useSubscription({
  getUserId: () => authStore.user?.id ?? '',
  onChanged: () => authStore.updateCredits(),
})

const stripeMembership = useStripeMembership({
  getUserId: () => authStore.user?.id ?? '',
  onChanged: () => authStore.updateCredits(),
})

const message = ref<{ type: 'success' | 'error', text: string } | null>(null)
const preferenceSaving = ref(false)
const statusLoading = ref(false)
const packagesLoading = ref(false)
const selectedBillingMode = ref<'subscription' | 'pass'>('subscription')
const selectedCurrency = ref<string>('usd')

type CapacitorAction = 'buy' | 'current' | 'upgrade' | 'downgrade'

const useStripeCatalog = computed(() => stripeMembership.plans.value.length > 0)
const stripeCurrent = computed(() => stripeMembership.current.value)
const currentCapacitor = computed(() => subscription.currentCapacitor.value)

const hasStripeSubscriptions = computed(() => stripeMembership.plans.value.some(p => p.billingKind === 'subscription'))
const hasStripePasses = computed(() => stripeMembership.plans.value.some(p => p.billingKind === 'pass'))

const billingModeOptions = computed(() => {
  if (!hasStripeSubscriptions.value || !hasStripePasses.value)
    return []
  return [
    { label: t('settings.pages.capacitor.billingMode.subscription'), value: 'subscription' as const },
    { label: t('settings.pages.capacitor.billingMode.pass'), value: 'pass' as const },
  ]
})

const visibleStripePlans = computed(() => {
  if (!useStripeCatalog.value)
    return []
  if (hasStripeSubscriptions.value && hasStripePasses.value)
    return stripeMembership.plans.value.filter(p => p.billingKind === selectedBillingMode.value)
  return stripeMembership.plans.value
})

const stripeCurrencyOptions = computed(() => {
  const list = visibleStripePlans.value
  if (list.length === 0)
    return []
  const first = Object.keys(list[0].currencies)
  return first
    .filter(currency => list.every(plan => currency in plan.currencies))
    .map(currency => ({ label: currency.toUpperCase(), value: currency }))
})

function syncStripeDefaults() {
  const prefersChinese = locale.value.toLowerCase().startsWith('zh')
  if (hasStripeSubscriptions.value && hasStripePasses.value)
    selectedBillingMode.value = prefersChinese ? 'pass' : 'subscription'
  else if (hasStripePasses.value)
    selectedBillingMode.value = 'pass'
  else
    selectedBillingMode.value = 'subscription'

  syncStripeCurrencyDefault()
}

function syncStripeCurrencyDefault() {
  const list = visibleStripePlans.value
  if (list.length === 0)
    return
  const available = stripeCurrencyOptions.value.map(o => o.value)
  if (available.includes(selectedCurrency.value))
    return
  const prefersChinese = locale.value.toLowerCase().startsWith('zh')
  if (prefersChinese && available.includes('cny'))
    selectedCurrency.value = 'cny'
  else
    selectedCurrency.value = list[0].defaultCurrency
}

watch(selectedBillingMode, () => syncStripeCurrencyDefault())

/** Unified active membership metadata across Stripe and legacy RevenueCat. */
const activeSummary = computed(() => {
  if (stripeCurrent.value) {
    return {
      expiresAt: stripeCurrent.value.expiresAt,
      willRenew: stripeCurrent.value.willRenew,
      isStripeSubscription: stripeCurrent.value.source === 'stripe_subscription',
    }
  }
  if (currentCapacitor.value) {
    return {
      expiresAt: currentCapacitor.value.expiresAt,
      willRenew: currentCapacitor.value.willRenew,
      isStripeSubscription: false,
    }
  }
  return null
})

/** The package of the current RevenueCat Capacitor. Null until packages load, or for a product that is no longer sold. */
const currentPackage = computed(() => {
  const productId = currentCapacitor.value?.productId
  return subscription.packages.value.find(item => item.productId === productId) ?? null
})

const currentStripePlan = computed(() => {
  const priceId = stripeCurrent.value?.stripePriceId
  if (priceId)
    return stripeMembership.plans.value.find(plan => plan.stripePriceId === priceId) ?? null
  const tier = stripeCurrent.value?.tier
  if (tier)
    return stripeMembership.plans.value.find(plan => plan.tier === tier) ?? null
  return null
})

const expirationLabel = computed(() => {
  const current = activeSummary.value
  if (!current?.expiresAt)
    return ''
  const date = formatDate(current.expiresAt, { dateStyle: 'medium' })
  return current.willRenew
    ? t('settings.pages.capacitor.renewsAt', { date })
    : t('settings.pages.capacitor.expiresAt', { date })
})

/** Without a reset interval, a Capacitor refills at its monthly renewal (or every 30 days on multi-month passes). */
const refillPeriod = computed(() => (useStripeCatalog.value ? stripeMembership.resetInterval.value : subscription.resetInterval.value) ?? 'month')
const quotaKey = computed(() => `settings.pages.capacitor.quota.${refillPeriod.value}`)

function capacitorAction(pkg: CapacitorPackage): CapacitorAction {
  const current = currentCapacitor.value
  if (!current)
    return 'buy'
  if (pkg.productId === current.productId)
    return 'current'
  return currentPackage.value && pkg.amountMicros < currentPackage.value.amountMicros ? 'downgrade' : 'upgrade'
}

type StripePlanAction = 'buy_sub' | 'buy_pass' | 'extend_pass' | 'current' | 'upgrade' | 'downgrade'

function stripePlanAction(plan: StripeMembershipPlan): StripePlanAction {
  const current = stripeCurrent.value
  if (plan.billingKind === 'pass') {
    if (current && current.source === 'stripe_pass' && current.tier === plan.tier)
      return 'extend_pass'
    return 'buy_pass'
  }
  if (!current || current.source !== 'stripe_subscription')
    return 'buy_sub'
  if (current.stripePriceId === plan.stripePriceId)
    return 'current'
  return plan.quota < current.quota ? 'downgrade' : 'upgrade'
}

const actionLabel: Record<Exclude<CapacitorAction, 'current'>, (name: string) => string> = {
  buy: name => t('settings.pages.capacitor.install', { name }),
  upgrade: name => t('settings.pages.capacitor.upgrade', { name }),
  downgrade: name => t('settings.pages.capacitor.downgrade', { name }),
}

const packageCards = computed(() => subscription.packages.value.map(pkg => ({ pkg, action: capacitorAction(pkg) })))

const stripePlanCards = computed(() => visibleStripePlans.value.map((plan) => {
  const copy = resolveStripePlanCopy(plan, locale.value)
  const action = stripePlanAction(plan)
  const priceText = plan.currencies[selectedCurrency.value] ?? plan.currencies[plan.defaultCurrency]
  const voiceChars = formatVoiceCharsEstimate(plan.quota, locale.value)
  return {
    plan,
    action,
    name: copy.name,
    benefit: copy.benefit,
    priceText,
    voiceChars,
  }
}))

const fallbackChoice = computed({
  get: () => fallbackToFlux.value,
  set: value => void savePreference(value),
})

const hasCapacitor = computed(() => activeSummary.value !== null || capacitorPercent.value != null)

/** An empty Capacitor stops chat and speech unless purchased Flux can pay. */
const capacitorEmpty = computed(() => capacitorPercent.value === 0 && !fallbackToFlux.value)

const numberFormat = computed(() => new Intl.NumberFormat(locale.value))

function formatDate(date: string | Date, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale.value, options).format(new Date(date))
}

const DAY_MS = 24 * 60 * 60 * 1000

/** A time within a day reads as a time of day. A later time keeps its date. */
function formatMoment(date: string | Date): string {
  const soon = Math.abs(new Date(date).getTime() - Date.now()) < DAY_MS
  return formatDate(date, soon ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' })
}

/** The percent with its sign apart, so the card can draw the sign smaller. */
const percentParts = computed(() => new Intl.NumberFormat(locale.value, { style: 'percent' }).formatToParts((capacitorPercent.value ?? 0) / 100))
const percentLabel = computed(() => percentParts.value.map(part => part.value).join(''))

/**
 * The debits of the current refill window, and the time of the read.
 * Null until the read finishes, and after a failed read. The card then shows the percent as a plain fill.
 */
const usage = ref<{ window: CapacitorUsage, readAt: Date } | null>(null)

const curve = computed(() => usage.value === null || capacitorPercent.value == null
  ? null
  : capacitorCurve(usage.value.window, capacitorPercent.value, usage.value.readAt))

/** The labels under the curve: the start, the middle, and the end of the window. A day window shows times. */
const axisLabels = computed(() => {
  if (!curve.value)
    return []
  const { startedAt, endsAt } = curve.value
  const options: Intl.DateTimeFormatOptions = endsAt.getTime() - startedAt.getTime() <= 2 * DAY_MS
    ? { timeStyle: 'short' }
    : { month: 'short', day: 'numeric' }
  const middle = new Date((startedAt.getTime() + endsAt.getTime()) / 2)
  return [startedAt, middle, endsAt].map(date => formatDate(date, options))
})

/** The product name and the tier of the current Capacitor. The card draws the tier as a chip. */
const capacitorTitle = computed(() => {
  const product = t('settings.pages.capacitor.name')
  if (stripeCurrent.value) {
    const planName = currentStripePlan.value
      ? resolveStripePlanCopy(currentStripePlan.value, locale.value).name
      : null
    if (planName && planName.startsWith(`${product} `))
      return { product, tier: planName.slice(product.length + 1) }
    return { product, tier: stripeCurrent.value.tier }
  }
  const name = currentPackage.value?.name
  if (!name)
    return { product, tier: null }
  return name.startsWith(`${product} `)
    ? { product, tier: name.slice(product.length + 1) }
    : { product: name, tier: null }
})

const fullLabel = computed(() => new Intl.NumberFormat(locale.value, { style: 'percent' }).format(1))

const gradientId = useId()

type ForecastPlacement = 'aboveRight' | 'aboveLeft' | 'belowLeft'

/** The offset of the forecast from the dot, and the corner that points at the dot. */
const FORECAST_PLACEMENT: Record<ForecastPlacement, { transform: string, corner: string }> = {
  aboveRight: { transform: 'translate(14px, calc(-100% - 10px))', corner: 'rounded-bl-sm' },
  aboveLeft: { transform: 'translate(calc(-100% - 14px), calc(-100% - 10px))', corner: 'rounded-br-sm' },
  belowLeft: { transform: 'translate(calc(-100% - 14px), 12px)', corner: 'rounded-tr-sm' },
}

/** The forecast is at most 36% of the card wide. Right of the dot, it fits until the dot passes this part of the width. */
const FORECAST_RIGHT_LIMIT = 0.6

/**
 * The forecast follows the dot. It stays on the side of the dot that has room.
 * On the left, it goes under the line, or over it when the dot is low.
 */
const forecastPlacement = computed(() => {
  const now = curve.value?.now ?? { x: 0, y: 0 }
  if (now.x <= CURVE_WIDTH * FORECAST_RIGHT_LIMIT)
    return FORECAST_PLACEMENT.aboveRight
  return now.y > CURVE_HEIGHT * 0.6 ? FORECAST_PLACEMENT.aboveLeft : FORECAST_PLACEMENT.belowLeft
})

const forecastLabel = computed(() => {
  const forecast = curve.value?.forecast
  if (!curve.value || !forecast)
    return null
  if (forecast.kind === 'empty')
    return t('settings.pages.capacitor.forecast.empty', { time: formatMoment(forecast.at) })
  return t('settings.pages.capacitor.forecast.left', {
    time: formatMoment(curve.value.endsAt),
    percent: new Intl.NumberFormat(locale.value, { style: 'percent' }).format(forecast.percent / 100),
  })
})

async function fetchUsage(isCurrent: () => boolean) {
  usage.value = null
  if (capacitorPercent.value == null)
    return
  // The curve is an addition to the percent. A failed read leaves the plain fill.
  const res = await client.api.v1.flux.capacitor.usage.$get().catch(() => null)
  if (!res?.ok || !isCurrent())
    return
  const data = await res.json()
  if (isCurrent())
    usage.value = { window: data, readAt: new Date() }
}

let identityVersion = 0
onScopeDispose(() => identityVersion += 1)

if (isStageTamagotchi()) {
  useEventListener(window, 'focus', () => {
    const version = identityVersion
    if (!authStore.user?.id || !useStripeCatalog.value)
      return
    void stripeMembership.refreshAll().then(() => {
      if (version === identityVersion)
        void fetchUsage(() => version === identityVersion)
    })
  })
}

watch(() => authStore.user?.id, async (userId, _previous, onCleanup) => {
  identityVersion += 1
  message.value = null
  usage.value = null
  preferenceSaving.value = false
  statusLoading.value = Boolean(userId)
  packagesLoading.value = Boolean(userId) && !fluxPurchaseDisabled
  let active = true
  onCleanup(() => active = false)
  if (!userId)
    return

  // Probe native Stripe memberships first. When configured on the server, Desktop/Web
  // sells Stripe subscriptions & prepaid passes directly while still allowing legacy
  // RevenueCat subscribers to view and manage their existing subscription.
  await stripeMembership.fetchMemberships()
  if (!active)
    return

  if (stripeMembership.plans.value.length > 0) {
    syncStripeDefaults()
    await authStore.updateCredits().catch(() => undefined)
    if (!active)
      return
    // If the user holds an active Capacitor from legacy RevenueCat rather than Stripe,
    // load RevenueCat customer info so their expiry and management link still appear.
    if (!stripeMembership.current.value && capacitorPercent.value != null)
      await subscription.fetchStatus().catch(() => undefined)
    if (!active)
      return
    statusLoading.value = false
    packagesLoading.value = false
    void fetchUsage(() => active)
    trackPricingViewed(ENTRY_SURFACE, selectedBillingMode.value === 'pass' ? 'one_time' : 'monthly')
    return
  }

  try {
    await subscription.fetchStatus()
  }
  catch {
    if (active)
      message.value = { type: 'error', text: t('settings.pages.capacitor.statusError') }
  }
  if (!active)
    return
  statusLoading.value = false
  void fetchUsage(() => active)
  if (fluxPurchaseDisabled)
    return
  await subscription.fetchPackages().catch(() => {
    if (active)
      message.value = { type: 'error', text: t('settings.pages.capacitor.packagesError') }
  })
  if (!active)
    return
  packagesLoading.value = false
  // Funnel step 1 for the subscription: the user sees the monthly plans.
  if (subscription.packages.value.length > 0)
    trackPricingViewed(ENTRY_SURFACE, 'monthly')
}, { immediate: true, flush: 'sync' })

async function savePreference(value: boolean) {
  const version = identityVersion
  preferenceSaving.value = true
  try {
    await subscription.setFallbackToFlux(value)
  }
  catch {
    if (version === identityVersion)
      message.value = { type: 'error', text: t('settings.pages.capacitor.preferenceError') }
  }
  finally {
    if (version === identityVersion)
      preferenceSaving.value = false
  }
}

function actionDisabled(pkg: CapacitorPackage): boolean {
  if (subscription.purchasingPackageId.value !== null)
    return true
  const action = capacitorAction(pkg)
  return action === 'current' || (action !== 'buy' && !subscription.managementUrl.value)
}

function stripeActionDisabled(plan: StripeMembershipPlan, action: StripePlanAction): boolean {
  if (stripeMembership.purchasingPriceId.value !== null || stripeMembership.portalLoading.value)
    return true
  if (action === 'current')
    return true
  if ((action === 'upgrade' || action === 'downgrade') && !stripeMembership.hasBillingPortal.value)
    return true
  return false
}

function stripeActionLabel(plan: StripeMembershipPlan, name: string, action: StripePlanAction): string {
  switch (action) {
    case 'buy_sub':
      return t('settings.pages.capacitor.install')
    case 'buy_pass':
      return t('settings.pages.capacitor.buyPass')
    case 'extend_pass':
      return t('settings.pages.capacitor.extendPass', { days: plan.durationDays ?? 30 })
    case 'upgrade':
      return t('settings.pages.capacitor.upgrade', { name })
    case 'downgrade':
      return t('settings.pages.capacitor.downgrade', { name })
    default:
      return ''
  }
}

async function handleManageStripeSubscription() {
  const version = identityVersion
  message.value = null
  try {
    await stripeMembership.openBillingPortal()
  }
  catch {
    if (version === identityVersion)
      message.value = { type: 'error', text: t('settings.pages.capacitor.portalError') }
  }
}

async function handleStripePlan(plan: StripeMembershipPlan, action: StripePlanAction) {
  if (action === 'current')
    return
  if (action === 'upgrade' || action === 'downgrade') {
    await handleManageStripeSubscription()
    return
  }

  const version = identityVersion
  message.value = null
  trackPlanSelected(plan.stripePriceId, {
    currency: selectedCurrency.value,
    entry_surface: ENTRY_SURFACE,
    payment_channel: 'stripe',
  })
  try {
    await stripeMembership.startCheckout(plan.stripePriceId, selectedCurrency.value)
  }
  catch {
    if (version === identityVersion)
      message.value = { type: 'error', text: t('settings.pages.capacitor.checkout.error') }
  }
}

function handleCapacitor(pkg: CapacitorPackage) {
  const action = capacitorAction(pkg)
  if (action === 'current')
    return
  if (action === 'buy') {
    void handleSubscribe(pkg)
    return
  }
  const url = subscription.managementUrl.value
  if (url)
    window.open(url, '_blank', 'noopener')
}

async function handleSubscribe(pkg: CapacitorPackage) {
  const version = identityVersion
  message.value = null
  // Funnel step 2: user picked a Capacitor plan. RevenueCat webhook confirms `payment_completed` on the server.
  trackPlanSelected(pkg.productId, { entry_surface: ENTRY_SURFACE, payment_channel: 'revenuecat' })
  try {
    const outcome = await subscription.purchaseCapacitor(pkg.packageId)
    if (version !== identityVersion)
      return
    if (outcome === 'cancelled') {
      message.value = { type: 'error', text: t('settings.pages.capacitor.checkout.canceled') }
      return
    }
    void fetchUsage(() => version === identityVersion)
    // RevenueCat reports the entitlement before the webhook charges the wallet.
    // The API reports a percent only after that charge.
    message.value = {
      type: 'success',
      text: outcome === 'activated' && capacitorPercent.value != null
        ? t('settings.pages.capacitor.checkout.success')
        : t('settings.pages.capacitor.checkout.pending'),
    }
  }
  catch {
    if (version === identityVersion)
      message.value = { type: 'error', text: t('settings.pages.capacitor.checkout.error') }
  }
}
</script>

<template>
  <section data-testid="capacitor-section" :class="['flex flex-col gap-6']">
    <Alert
      v-if="message"
      :tone="message.type === 'success' ? 'success' : 'danger'"
      live="polite"
    >
      {{ message.text }}
    </Alert>

    <Skeleton v-if="statusLoading" :class="['h-40 rounded-2xl']" />

    <!-- With a Capacitor: how much is left, when it refills, and when the subscription renews or pass expires. -->
    <template v-else-if="hasCapacitor">
      <!-- The fill of the card is the Capacitor. With the usage of the window, its top edge is the curve of that window. -->
      <div
        data-testid="capacitor-hero"
        :class="[
          'relative overflow-hidden rounded-2xl',
          'bg-neutral-100 dark:bg-neutral-800',
          curve ? 'h-72' : '',
        ]"
      >
        <template v-if="curve">
          <!-- The level of a full Capacitor. The space above it keeps the line off the top edge of the card. -->
          <div
            aria-hidden="true"
            :style="{ top: `${CURVE_FULL_Y}%` }"
            :class="['absolute inset-x-0 border-0 border-t border-dashed', 'border-neutral-300 dark:border-neutral-600']"
          />
          <span
            aria-hidden="true"
            :style="{ top: `calc(${CURVE_FULL_Y}% - 1.375rem)` }"
            :class="['absolute right-6 text-xs tabular-nums', 'text-neutral-400 dark:text-neutral-500']"
          >
            {{ fullLabel }}
          </span>
          <svg
            data-testid="capacitor-curve"
            :viewBox="`0 0 ${CURVE_WIDTH} ${CURVE_HEIGHT}`"
            preserveAspectRatio="none"
            aria-hidden="true"
            :class="['capacitor-reveal absolute inset-0 size-full', 'text-primary-500 dark:text-primary-400']"
          >
            <defs>
              <linearGradient :id="`${gradientId}-fill`" gradientUnits="userSpaceOnUse" x1="0" :y1="CURVE_FULL_Y" x2="0" :y2="CURVE_HEIGHT">
                <stop offset="0" stop-color="currentColor" stop-opacity="0.34" />
                <stop offset="1" stop-color="currentColor" stop-opacity="0.05" />
              </linearGradient>
              <linearGradient :id="`${gradientId}-line`" gradientUnits="userSpaceOnUse" x1="0" y1="0" :x2="Math.max(curve.now.x, 1)" y2="0">
                <stop offset="0" stop-color="currentColor" stop-opacity="0.45" />
                <stop offset="1" stop-color="currentColor" />
              </linearGradient>
            </defs>
            <path :d="curve.area" :fill="`url(#${gradientId}-fill)`" />
            <path
              v-if="curve.projection"
              :d="curve.projection"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-dasharray="4 6"
              stroke-linecap="round"
              stroke-opacity="0.8"
              vector-effect="non-scaling-stroke"
            />
            <path
              :d="curve.line"
              fill="none"
              :stroke="`url(#${gradientId}-line)`"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              vector-effect="non-scaling-stroke"
            />
          </svg>
          <!-- The dot of the current percent, with a ring that pulses. -->
          <span
            aria-hidden="true"
            :style="{ left: `${curve.now.x / 10}%`, top: `${curve.now.y}%` }"
            :class="['absolute size-0']"
          >
            <span :class="['capacitor-pulse absolute size-4.5 rounded-full -left-2.25 -top-2.25', 'bg-primary-500 dark:bg-primary-400']" />
            <span :class="['capacitor-fade absolute size-6.5 rounded-full -left-3.25 -top-3.25', 'bg-primary-400/25']" />
            <span
              :class="[
                'capacitor-pop absolute size-3.25 rounded-full -left-1.625 -top-1.625',
                'border-2.5 border-solid border-primary-500 bg-white dark:border-primary-400 dark:bg-neutral-900',
              ]"
            />
          </span>
          <!-- A narrow card has no room for the forecast beside the dot. -->
          <div
            v-if="forecastLabel"
            :style="{ left: `${curve.now.x / 10}%`, top: `${curve.now.y}%`, transform: forecastPlacement.transform }"
            :class="['absolute z-1 hidden max-w-[36%] sm:block']"
          >
            <p
              data-testid="capacitor-forecast"
              :class="[
                'capacitor-rise rounded-xl px-3 py-1.75 text-[13px] leading-snug',
                forecastPlacement.corner,
                'bg-white text-neutral-700 shadow-lg shadow-primary-600/15 dark:bg-neutral-900 dark:text-neutral-200',
              ]"
            >
              {{ forecastLabel }}
            </p>
          </div>
          <div
            aria-hidden="true"
            :class="[
              'absolute inset-x-6 bottom-3 flex justify-between text-xs tabular-nums',
              'text-neutral-500 dark:text-neutral-400',
            ]"
          >
            <span v-for="(label, index) in axisLabels" :key="index">{{ label }}</span>
          </div>
        </template>
        <!-- Without the usage of the window, the fill is a plain bar of the percent. -->
        <span
          v-else
          aria-hidden="true"
          :style="{ width: `${capacitorPercent ?? 0}%` }"
          :class="[
            'absolute inset-y-0 left-0 transition-[width] duration-500 ease-out motion-reduce:transition-none',
            'bg-primary-500/20 dark:bg-primary-400/20',
          ]"
        />

        <div :class="[curve ? 'absolute bottom-10 left-7 right-7' : 'relative p-7', 'flex flex-col items-start']">
          <!-- On a narrow card the text wraps to more lines. With the curve, the icon then has no room under the line of a full Capacitor. -->
          <span
            aria-hidden="true"
            :class="[
              'i-airi-icons:capacitor-bold-duotone mb-2.5 size-11',
              'text-primary-500 dark:text-primary-400',
              { 'hidden sm:block': curve },
            ]"
          />
          <div :class="['max-w-full flex items-center gap-2 text-xs tracking-widest font-mono uppercase', 'text-neutral-500 dark:text-neutral-400']">
            <span :class="['truncate']">{{ capacitorTitle.product }}</span>
            <span
              v-if="capacitorTitle.tier"
              data-testid="capacitor-tier"
              :class="['shrink-0 rounded-md px-1.75 py-0.25 text-[11px] text-white', 'bg-primary-500 dark:bg-primary-600']"
            >
              {{ capacitorTitle.tier }}
            </span>
          </div>
          <div
            data-testid="capacitor-percent"
            :aria-label="t('settings.pages.capacitor.left', { percent: percentLabel })"
            :class="['mt-1.5 text-6xl font-light leading-none tracking-tight tabular-nums']"
          >
            <span
              v-for="(part, index) in percentParts" :key="index"
              aria-hidden="true"
              :class="[part.type === 'integer' ? '' : 'text-2xl text-neutral-500 dark:text-neutral-400']"
            >{{ part.value }}</span>
          </div>
          <div
            :class="[
              'mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px]',
              'text-neutral-600 dark:text-neutral-300',
            ]"
          >
            <span v-if="capacitorRechargesAt" :class="['inline-flex items-center gap-1']">
              <span aria-hidden="true" :class="['i-solar:refresh-linear size-3.5']" />
              {{ t('settings.pages.capacitor.rechargesAt', { date: formatMoment(capacitorRechargesAt) }) }}
            </span>
            <span v-if="activeSummary?.expiresAt" :class="['inline-flex items-center gap-1']">
              <span aria-hidden="true" :class="['i-solar:calendar-linear size-3.5']" />
              {{ expirationLabel }}
            </span>
            <button
              v-if="activeSummary?.isStripeSubscription && stripeMembership.hasBillingPortal.value"
              type="button"
              :disabled="stripeMembership.portalLoading.value"
              :class="[
                'inline-flex cursor-pointer items-center gap-0.5 rounded-md border-0 bg-transparent p-0 text-[13px]',
                'text-primary-600 dark:text-primary-400',
                'hover:underline hover:underline-offset-2 disabled:opacity-50',
                'focus-visible:outline-2 focus-visible:outline-primary-500 focus-visible:outline-offset-2',
              ]"
              @click="handleManageStripeSubscription"
            >
              {{ t('settings.pages.capacitor.manageSubscription') }}
              <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-3.5']" />
            </button>
            <a
              v-else-if="subscription.managementUrl.value"
              :href="subscription.managementUrl.value"
              target="_blank"
              rel="noopener"
              :class="[
                'inline-flex items-center gap-0.5 rounded-md',
                'text-primary-600 dark:text-primary-400',
                'hover:underline hover:underline-offset-2',
                'focus-visible:outline-2 focus-visible:outline-primary-500 focus-visible:outline-offset-2',
              ]"
            >
              {{ t('settings.pages.capacitor.manageSubscription') }}
              <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-3.5']" />
            </a>
          </div>
        </div>
      </div>

      <Alert v-if="capacitorEmpty" tone="warning">
        {{ t('settings.pages.capacitor.empty') }}
      </Alert>

      <div
        :class="[
          'rounded-xl border-2 border-solid px-4.5 py-3.5',
          'border-neutral-100 bg-neutral-50 dark:border-neutral-900 dark:bg-neutral-900',
        ]"
      >
        <FieldCheckbox
          v-model="fallbackChoice"
          :disabled="preferenceSaving"
          :label="t('settings.pages.capacitor.fallbackToFlux')"
          :description="t('settings.pages.capacitor.fallbackToFluxHint')"
        />
      </div>
    </template>

    <!-- Without a Capacitor: say what a subscription gives, before the packages. -->
    <div
      v-else
      data-testid="capacitor-offer"
      :class="['flex flex-col items-start rounded-2xl px-8 py-7', 'bg-neutral-100 dark:bg-neutral-800']"
    >
      <span aria-hidden="true" :class="['i-airi-icons:capacitor-bold-duotone mb-3.5 size-14', 'text-primary-500 dark:text-primary-400']" />
      <div :class="['text-xs tracking-widest', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.capacitor.offer.none') }}
      </div>
      <h2 :class="['mb-1.5 mt-2 text-[22px] leading-snug']">
        {{ offers[refillPeriod] }}
      </h2>
      <p :class="['text-[13px]', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.capacitor.offer.hint') }}
      </p>
    </div>

    <!-- Native Stripe Memberships & Prepaid Passes -->
    <section
      v-if="useStripeCatalog && !fluxPurchaseDisabled"
      data-testid="capacitor-packages"
      :class="['flex flex-col gap-3.5']"
    >
      <div :class="['flex flex-wrap items-end justify-between gap-3']">
        <div>
          <h2 :class="['mb-1 text-xl']">
            {{ hasCapacitor ? t('settings.pages.capacitor.change') : t('settings.pages.capacitor.choose') }}
          </h2>
          <p :class="['text-[13px]', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.capacitor.packagesHint') }}
          </p>
        </div>

        <div :class="['flex flex-wrap items-center gap-2']">
          <SelectTab
            v-if="billingModeOptions.length > 1"
            v-model="selectedBillingMode"
            :options="billingModeOptions"
            size="sm"
          />
          <SelectTab
            v-if="stripeCurrencyOptions.length > 1"
            v-model="selectedCurrency"
            :options="stripeCurrencyOptions"
            size="sm"
          />
        </div>
      </div>

      <div :class="['grid grid-cols-1 gap-3.5', 'sm:grid-cols-3']">
        <div
          v-for="item in stripePlanCards" :key="item.plan.stripePriceId"
          :class="[
            'relative flex flex-col gap-1 rounded-xl border-2 border-solid px-5 py-4.5',
            item.action === 'current' || item.plan.recommended
              ? 'border-transparent bg-primary-50 dark:bg-primary-900/20'
              : 'border-neutral-100 bg-white dark:border-neutral-900 dark:bg-neutral-900/20',
          ]"
        >
          <div :class="['min-h-6 flex items-center justify-between gap-2']">
            <span :class="['truncate text-xs tracking-widest font-mono uppercase', 'text-neutral-500 dark:text-neutral-400']">
              {{ item.name }}
            </span>
            <span
              v-if="item.action === 'current'"
              :class="[
                'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs',
                'bg-primary-100 text-primary-700 dark:bg-primary-900/60 dark:text-primary-200',
              ]"
            >
              <span aria-hidden="true" :class="['i-solar:check-circle-bold size-3.5']" />
              {{ t('settings.pages.capacitor.currentPackage') }}
            </span>
            <span
              v-else-if="item.plan.recommended"
              :class="[
                'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                'bg-primary-500 text-white',
              ]"
            >
              {{ t('settings.pages.capacitor.recommended') }}
            </span>
          </div>

          <i18n-t :keypath="quotaKey" tag="p" scope="global" :class="['text-[13px]', 'text-neutral-500 dark:text-neutral-400']">
            <template #quota>
              <span :class="['text-[32px] leading-tight tabular-nums', 'text-neutral-900 dark:text-neutral-50']">{{ numberFormat.format(item.plan.quota) }}</span>
            </template>
          </i18n-t>

          <p :class="['text-xs', 'text-primary-600/90 dark:text-primary-300/90']">
            {{ t('settings.pages.capacitor.voiceEstimate', { chars: item.voiceChars }) }}
          </p>

          <p v-if="item.benefit" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ item.benefit }}
          </p>
          <p v-else-if="item.plan.billingKind === 'pass'" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.capacitor.passHint') }}
          </p>

          <div :class="['mt-auto min-h-13 flex flex-wrap items-end justify-between gap-3 pt-3.5']">
            <div :class="['flex items-baseline gap-1']">
              <span :class="['text-lg tabular-nums', 'text-neutral-800 dark:text-neutral-100']">
                {{ item.priceText }}
              </span>
              <span :class="['text-[13px] text-neutral-400']">
                {{ item.plan.billingKind === 'pass'
                  ? t('settings.pages.capacitor.perDays', { days: item.plan.durationDays ?? 30 })
                  : t('settings.pages.capacitor.perMonth') }}
              </span>
            </div>
            <Button
              v-if="item.action !== 'current'"
              :variant="item.action === 'downgrade' ? 'secondary' : 'primary'"
              :color="item.action === 'downgrade' ? 'neutral' : 'primary'"
              :icon="item.action === 'upgrade' || item.action === 'downgrade' ? 'i-solar:arrow-right-up-linear' : undefined"
              icon-position="end"
              :label="stripeActionLabel(item.plan, item.name, item.action)"
              :loading="stripeMembership.purchasingPriceId.value === item.plan.stripePriceId"
              :disabled="stripeActionDisabled(item.plan, item.action)"
              @click="handleStripePlan(item.plan, item.action)"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- Fallback RevenueCat Packages (when Stripe membership catalog is not configured) -->
    <section
      v-else-if="packagesLoading || subscription.packages.value.length > 0"
      data-testid="capacitor-packages"
      :class="['flex flex-col gap-3.5']"
      :aria-busy="packagesLoading"
    >
      <div>
        <h2 :class="['mb-1 text-xl']">
          {{ hasCapacitor ? t('settings.pages.capacitor.change') : t('settings.pages.capacitor.choose') }}
        </h2>
        <p :class="['text-[13px]', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.capacitor.packagesHint') }}
        </p>
      </div>
      <div :class="['grid grid-cols-1 gap-3.5', 'sm:grid-cols-3']">
        <template v-if="packagesLoading">
          <Skeleton v-for="i in 3" :key="i" :class="['h-36 rounded-xl']" />
        </template>
        <template v-else>
          <div
            v-for="{ pkg, action } in packageCards" :key="pkg.packageId"
            :class="[
              'flex flex-col gap-1 rounded-xl border-2 border-solid px-5 py-4.5',
              // The tinted fill and the badge show the current Capacitor, so its card hides the border.
              action === 'current'
                ? 'border-transparent bg-primary-50 dark:bg-primary-900/20'
                : 'border-neutral-100 bg-white dark:border-neutral-900 dark:bg-neutral-900/20',
            ]"
          >
            <div :class="['min-h-6 flex items-center justify-between gap-2']">
              <span :class="['truncate text-xs tracking-widest font-mono uppercase', 'text-neutral-500 dark:text-neutral-400']">
                {{ pkg.name ?? pkg.productId }}
              </span>
              <span
                v-if="action === 'current'"
                :class="[
                  'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs',
                  'bg-primary-100 text-primary-700 dark:bg-primary-900/60 dark:text-primary-200',
                ]"
              >
                <span aria-hidden="true" :class="['i-solar:check-circle-bold size-3.5']" />
                {{ t('settings.pages.capacitor.currentPackage') }}
              </span>
            </div>
            <i18n-t :keypath="quotaKey" tag="p" scope="global" :class="['text-[13px]', 'text-neutral-500 dark:text-neutral-400']">
              <template #quota>
                <span :class="['text-[32px] leading-tight tabular-nums', 'text-neutral-900 dark:text-neutral-50']">{{ numberFormat.format(pkg.quota) }}</span>
              </template>
            </i18n-t>
            <p v-if="pkg.benefit" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ pkg.benefit }}
            </p>

            <div :class="['mt-auto min-h-13 flex flex-wrap items-end justify-between gap-3 pt-3.5']">
              <div :class="['flex items-baseline gap-1']">
                <span :class="['text-lg tabular-nums', 'text-neutral-800 dark:text-neutral-100']">
                  {{ pkg.formattedPrice }}
                </span>
                <span :class="['text-[13px] text-neutral-400']">
                  {{ t('settings.pages.capacitor.perMonth') }}
                </span>
              </div>
              <Button
                v-if="action !== 'current'"
                :variant="action === 'downgrade' ? 'secondary' : 'primary'"
                :color="action === 'downgrade' ? 'neutral' : 'primary'"
                :icon="action === 'buy' ? undefined : 'i-solar:arrow-right-up-linear'"
                icon-position="end"
                :label="actionLabel[action](pkg.name ?? pkg.productId)"
                :loading="subscription.purchasingPackageId.value === pkg.packageId"
                :disabled="actionDisabled(pkg)"
                @click="handleCapacitor(pkg)"
              />
            </div>
          </div>
        </template>
      </div>
    </section>
  </section>
</template>

<style scoped>
/* The curve draws from the start of the window to now. Then the dot and the forecast appear. */
.capacitor-reveal {
  animation: capacitor-reveal 1.2s cubic-bezier(0.4, 0, 0.2, 1) both;
}

.capacitor-pop {
  animation: capacitor-pop 0.45s 1s cubic-bezier(0.3, 1.6, 0.5, 1) both;
}

.capacitor-fade {
  animation: capacitor-fade 0.4s 1s both;
}

.capacitor-pulse {
  animation: capacitor-pulse 2.4s 1.4s ease-out infinite both;
}

.capacitor-rise {
  animation: capacitor-rise 0.5s 1.3s both;
}

@keyframes capacitor-reveal {
  from {
    clip-path: inset(0 100% 0 0);
  }

  to {
    clip-path: inset(0 0 0 0);
  }
}

@keyframes capacitor-pop {
  from {
    transform: scale(0);
  }
}

@keyframes capacitor-fade {
  from {
    opacity: 0;
  }
}

@keyframes capacitor-pulse {
  0% {
    opacity: 0.45;
    transform: scale(0.6);
  }

  70%,
  100% {
    opacity: 0;
    transform: scale(2.6);
  }
}

@keyframes capacitor-rise {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .capacitor-reveal,
  .capacitor-pop,
  .capacitor-fade,
  .capacitor-rise {
    animation: none;
  }

  .capacitor-pulse {
    display: none;
  }
}
</style>
