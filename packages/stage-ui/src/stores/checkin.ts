import type {} from 'pinia-plugin-synced'

import type { DailyCheckInCalendarEntry } from '../utils/checkin-calendar'

import { utc } from '@date-fns/utc'
import { errorMessageFrom } from '@moeru/std'
import {
  checkInServiceClaimDailyCheckIn,
  checkInServiceGetDailyCheckInCalendar,
  checkInServiceGetDailyCheckInStatus,
} from '@proj-airi/cloud-client'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { format } from 'date-fns'
import { defineStore } from 'pinia'
import { array, boolean, number, object, optional, parse, picklist, string, union } from 'valibot'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { authedFetch } from '../libs/auth-fetch'
import { analyticsSurface } from '../libs/product-signals/surface'
import { getCloudUrl } from '../libs/server'
import { currentUtcMonth } from '../utils/checkin-calendar'
import { useAuthStore } from './auth'

/** Keep pre-send check-in fast so auth refresh or Cloud latency never stalls an official chat turn. */
const REQUEST_TIMEOUT_MS = 3_000
/** Keep the `+N` indicator visible beside the Flux number long enough to notice. */
const BADGE_DURATION_MS = 8_000
const CLAIMED_DAY_STORAGE_KEY = defineProfileSetting('checkin', 'claimed-day', { syncGroup: 'preferences' })
const NOTICE_MUTED_STORAGE_KEY = defineProfileSetting('checkin', 'notice-muted', { syncGroup: 'preferences' })

const protoInt64Schema = union([string(), number()])

const claimStatusSchema = picklist([
  'claimed',
  'already_claimed',
  'disabled',
  'email_unverified',
  'budget_exhausted',
  'cap_reached',
  'ineligible',
])

const claimResponseSchema = object({
  status: claimStatusSchema,
  day: optional(string(), ''),
  rewardFlux: optional(protoInt64Schema, '0'),
  grantedFlux: optional(protoInt64Schema, '0'),
  balance: optional(protoInt64Schema, '0'),
  transactionId: optional(string(), ''),
  claimedAt: optional(string(), ''),
  currentStreak: optional(protoInt64Schema, 0),
  longestStreak: optional(protoInt64Schema, 0),
  totalDays: optional(protoInt64Schema, 0),
  totalGrantedFlux: optional(protoInt64Schema, '0'),
  baseRewardFlux: optional(protoInt64Schema, '0'),
  streakBonusFlux: optional(protoInt64Schema, '0'),
  maxRewardFlux: optional(protoInt64Schema, '0'),
  nextRewardFlux: optional(protoInt64Schema, '0'),
})

const statusResponseSchema = object({
  enabled: optional(boolean(), false),
  day: optional(string(), ''),
  claimed: optional(boolean(), false),
  currentStreak: optional(protoInt64Schema, 0),
  baseRewardFlux: optional(protoInt64Schema, '0'),
  streakBonusFlux: optional(protoInt64Schema, '0'),
  maxRewardFlux: optional(protoInt64Schema, '0'),
  nextRewardFlux: optional(protoInt64Schema, '0'),
})

const calendarDaySchema = object({
  day: optional(string(), ''),
  grantedFlux: optional(protoInt64Schema, '0'),
  streakDays: optional(protoInt64Schema, 0),
  claimedAt: optional(string(), ''),
})

const calendarResponseSchema = object({
  enabled: optional(boolean(), false),
  month: optional(string(), ''),
  today: optional(string(), ''),
  claimedToday: optional(boolean(), false),
  rewardFlux: optional(protoInt64Schema, '0'),
  budgetRemaining: optional(boolean(), false),
  currentStreak: optional(protoInt64Schema, 0),
  longestStreak: optional(protoInt64Schema, 0),
  totalDays: optional(protoInt64Schema, 0),
  totalGrantedFlux: optional(protoInt64Schema, '0'),
  lastClaimedDay: optional(string(), ''),
  days: optional(array(calendarDaySchema), []),
  baseRewardFlux: optional(protoInt64Schema, '0'),
  streakBonusFlux: optional(protoInt64Schema, '0'),
  maxRewardFlux: optional(protoInt64Schema, '0'),
  nextRewardFlux: optional(protoInt64Schema, '0'),
})

export type DailyCheckInClaimStatus = 'claimed' | 'already_claimed' | 'disabled' | 'email_unverified' | 'budget_exhausted' | 'cap_reached' | 'ineligible'

export interface DailyCheckInReward {
  amount: number
  day: string
  currentStreak: number
}

export interface DailyCheckInSummary {
  enabled: boolean
  day: string
  claimedToday: boolean
  currentStreak: number
}

export interface DailyCheckInBadgeState {
  userId: string
  amount: number
  day: string
  expiresAt: number
}

export interface DailyCheckInNoticeState {
  userId: string
  amount: number
  day: string
  /** Active consecutive UTC day streak reported by Cloud, or 0 when unavailable. */
  currentStreak?: number
}

export interface DailyCheckInCalendarData {
  enabled: boolean
  month: string
  today: string
  claimedToday: boolean
  rewardFlux: number
  budgetRemaining: boolean
  currentStreak: number
  longestStreak: number
  totalDays: number
  totalGrantedFlux: number
  lastClaimedDay: string
  days: DailyCheckInCalendarEntry[]
  baseRewardFlux: number
  streakBonusFlux: number
  maxRewardFlux: number
  nextRewardFlux: number
}

export interface DailyCheckInClaimOutcome {
  status: DailyCheckInClaimStatus
  day: string
  rewardFlux: number
  grantedFlux: number
  balance: number
  currentStreak: number
  longestStreak: number
  totalDays: number
  totalGrantedFlux: number
  baseRewardFlux: number
  streakBonusFlux: number
  maxRewardFlux: number
  nextRewardFlux: number
}

function parseProtoInt(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/** Formats the current UTC date as `yyyy-MM-dd` to match Cloud's daily check-in key. */
export function currentUtcDay(date: Date = new Date()): string {
  return format(utc(date), 'yyyy-MM-dd')
}

/**
 * Replicates the check-in reward across Electron renderers via `pinia-plugin-synced`.
 *
 * On Desktop, the chat turn and its claim run in the leader renderer, but the composer
 * that shows the notice is in the chat window. Both the transient `+N` badge and the
 * notice must cross that boundary.
 *
 * Kept separate from `useCheckInStore` so controllers, timers, and local
 * persistence stay outside synchronized state.
 */
export const useCheckInBadgeStore = defineStore('daily-checkin-badge', () => {
  const badge = ref<DailyCheckInBadgeState | null>(null)
  /** The last reward that the composer notice reports. `null` after any renderer dismisses it. */
  const notice = ref<DailyCheckInNoticeState | null>(null)

  function publish(next: DailyCheckInBadgeState | null) {
    badge.value = next
  }

  function publishNotice(next: DailyCheckInNoticeState | null) {
    notice.value = next
  }

  return {
    badge,
    notice,
    publish,
    publishNotice,
  }
}, {
  synced: {
    state: true,
  },
})

/**
 * Owns daily Flux check-in state for the signed-in account.
 *
 * State model:
 * - `claimedDays` persists the last claimed UTC day per account ID so subsequent
 *   messages on the same day skip the Cloud request.
 * - `skippedDay` suppresses repeated pre-chat calls during the same session when Cloud
 *   reports the campaign disabled, budget exhausted, or the account ineligible.
 * - `summary` caches the lightweight menu-entry summary (`enabled`, `claimedToday`,
 *   `currentStreak`) for the current UTC day so account menus stay uncluttered when
 *   daily check-in is disabled.
 * - `useCheckInBadgeStore` replicates the transient `+N` badge snapshot across
 *   renderer windows through `pinia-plugin-synced`.
 * - `recentReward` drives the lightweight chat bubble. It reads the synced notice
 *   snapshot, so the chat window shows a reward that the leader renderer claimed.
 *   Dismissing or muting the bubble leaves the Flux `+N` badge intact.
 */
export const useCheckInStore = defineStore('daily-checkin', () => {
  const auth = useAuthStore()
  const badgeStore = useCheckInBadgeStore()
  const baseUrl = getCloudUrl()

  const persistenceOptions = { listenToChanges: false }
  const claimedDays = useProfileSetting<Record<string, string>>(CLAIMED_DAY_STORAGE_KEY, {}, persistenceOptions)
  const noticeMuted = useProfileSetting<boolean>(NOTICE_MUTED_STORAGE_KEY, false, persistenceOptions)

  const badgeVisible = shallowRef(false)
  const badgeAmount = shallowRef(0)
  const skippedDay = shallowRef('')
  const summary = ref<DailyCheckInSummary | null>(null)

  const signedIn = computed(() => auth.isAuthenticated && auth.hasCredentials)
  const currentUserId = computed(() => auth.user?.id ?? '')

  // A snapshot of another account never shows, so an account switch needs no write to synced state.
  const recentReward = computed<DailyCheckInReward | null>(() => {
    const notice = badgeStore.notice
    if (!signedIn.value || !notice || notice.userId !== currentUserId.value)
      return null
    return {
      amount: notice.amount,
      day: notice.day,
      currentStreak: notice.currentStreak ?? 0,
    }
  })

  const fluxDeltaLabel = computed(() => {
    if (!badgeVisible.value || badgeAmount.value <= 0)
      return null
    return `+${badgeAmount.value}`
  })

  const noticeVisible = computed(() => (
    recentReward.value !== null
    && recentReward.value.amount > 0
    && !noticeMuted.value
  ))

  const menuEnabled = computed(() => signedIn.value && summary.value?.enabled === true)
  const menuClaimedToday = computed(() => summary.value?.claimedToday === true)
  const menuCurrentStreak = computed(() => summary.value?.currentStreak ?? 0)

  let generation = 0
  let controller = new AbortController()
  let inFlight: Promise<void> | null = null
  let statusInFlight: Promise<void> | null = null
  let statusLoadedDay = ''
  let badgeTimer: ReturnType<typeof setTimeout> | undefined

  function clearBadgeTimer() {
    if (badgeTimer !== undefined) {
      clearTimeout(badgeTimer)
      badgeTimer = undefined
    }
  }

  function syncBadgeVisibility() {
    clearBadgeTimer()
    const active = badgeStore.badge
    if (!signedIn.value || !currentUserId.value || !active || active.userId !== currentUserId.value || active.amount <= 0) {
      badgeVisible.value = false
      badgeAmount.value = 0
      return
    }

    const remainingMs = active.expiresAt - Date.now()
    if (remainingMs <= 0) {
      badgeVisible.value = false
      badgeAmount.value = 0
      return
    }

    badgeAmount.value = active.amount
    badgeVisible.value = true
    badgeTimer = setTimeout(() => {
      badgeVisible.value = false
      badgeAmount.value = 0
      badgeTimer = undefined
    }, remainingMs)
  }

  function reset() {
    generation++
    controller.abort()
    controller = new AbortController()
    inFlight = null
    statusInFlight = null
    statusLoadedDay = ''
    clearBadgeTimer()
    badgeVisible.value = false
    badgeAmount.value = 0
    skippedDay.value = ''
    summary.value = null
  }

  function recordClaimedDay(userId: string, day: string) {
    if (!userId || !day)
      return
    claimedDays.value = { ...claimedDays.value, [userId]: day }
  }

  function updateSummary(next: DailyCheckInSummary) {
    summary.value = next
    statusLoadedDay = next.day || currentUtcDay()
  }

  function showReward(userId: string, amount: number, day: string, currentStreak: number) {
    badgeStore.publishNotice({ userId, amount, day, currentStreak })
    badgeStore.publish({
      userId,
      amount,
      day,
      expiresAt: Date.now() + BADGE_DURATION_MS,
    })
    syncBadgeVisibility()
  }

  function dismissNotice() {
    badgeStore.publishNotice(null)
  }

  function muteNotice() {
    noticeMuted.value = true
    badgeStore.publishNotice(null)
  }

  function setNoticeMuted(muted: boolean) {
    noticeMuted.value = muted
    if (muted)
      badgeStore.publishNotice(null)
  }

  function applyClaimOutcome(userId: string, today: string, rawData: unknown): DailyCheckInClaimOutcome {
    const parsed = parse(claimResponseSchema, rawData)
    const day = parsed.day || today
    const rewardFlux = parseProtoInt(parsed.rewardFlux)
    const grantedFlux = parseProtoInt(parsed.grantedFlux)
    const balance = parseProtoInt(parsed.balance)
    const currentStreak = parseProtoInt(parsed.currentStreak)
    const longestStreak = parseProtoInt(parsed.longestStreak)
    const totalDays = parseProtoInt(parsed.totalDays)
    const totalGrantedFlux = parseProtoInt(parsed.totalGrantedFlux)
    const baseRewardFlux = parseProtoInt(parsed.baseRewardFlux)
    const streakBonusFlux = parseProtoInt(parsed.streakBonusFlux)
    const maxRewardFlux = parseProtoInt(parsed.maxRewardFlux)
    const nextRewardFlux = parseProtoInt(parsed.nextRewardFlux)

    if (parsed.status === 'claimed') {
      recordClaimedDay(userId, day)
      updateSummary({ enabled: true, day, claimedToday: true, currentStreak })
      if (grantedFlux > 0) {
        auth.credits = balance
        showReward(userId, grantedFlux, day, currentStreak)
        void auth.updateCredits()
      }
    }
    else if (parsed.status === 'already_claimed' || parsed.status === 'cap_reached') {
      recordClaimedDay(userId, day)
      updateSummary({ enabled: true, day, claimedToday: true, currentStreak })
    }
    else if (parsed.status === 'disabled') {
      skippedDay.value = day
      updateSummary({ enabled: false, day, claimedToday: false, currentStreak: 0 })
    }
    else {
      skippedDay.value = day
    }

    return {
      status: parsed.status,
      day,
      rewardFlux,
      grantedFlux,
      balance,
      currentStreak,
      longestStreak,
      totalDays,
      totalGrantedFlux,
      baseRewardFlux,
      streakBonusFlux,
      maxRewardFlux,
      nextRewardFlux,
    }
  }

  /**
   * Loads the lightweight check-in status once per UTC day for menu entry visibility and streak badges.
   * Silently ignores errors so header and menu surfaces stay responsive if Cloud is unreachable.
   */
  async function ensureStatusLoaded(): Promise<void> {
    if (!signedIn.value)
      return

    const today = currentUtcDay()
    if (statusLoadedDay === today && summary.value !== null)
      return

    if (statusInFlight)
      return statusInFlight

    const userId = currentUserId.value
    const requestGeneration = generation
    const task = (async () => {
      try {
        const { data, error } = await checkInServiceGetDailyCheckInStatus({
          baseUrl,
          fetch: authedFetch,
          signal: controller.signal,
        })
        if (requestGeneration !== generation || error || !data)
          return

        const parsed = parse(statusResponseSchema, data)
        const day = parsed.day || today
        if (parsed.claimed)
          recordClaimedDay(userId, day)
        updateSummary({
          enabled: parsed.enabled,
          day,
          claimedToday: parsed.claimed,
          currentStreak: parseProtoInt(parsed.currentStreak),
        })
      }
      catch {
        // Keep header/menu quiet on transient network failures.
      }
    })()

    statusInFlight = task
    try {
      await task
    }
    finally {
      if (statusInFlight === task)
        statusInFlight = null
    }
  }

  /**
   * Attempts a daily check-in before sending an official-provider chat message.
   * Bounds the complete operation (including auth token acquisition/refresh) to
   * `REQUEST_TIMEOUT_MS` and never throws so chat remains usable.
   */
  async function claimBeforeOfficialChat(): Promise<void> {
    if (!signedIn.value)
      return

    const userId = currentUserId.value
    const today = currentUtcDay()
    if ((userId && claimedDays.value[userId] === today) || skippedDay.value === today)
      return

    if (inFlight)
      return inFlight

    const requestGeneration = generation
    const requestController = new AbortController()
    const onStoreAbort = () => requestController.abort()
    controller.signal.addEventListener('abort', onStoreAbort, { once: true })

    let timedOut = false
    let timeoutId: ReturnType<typeof setTimeout> | undefined

    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true
        requestController.abort()
        console.warn('Daily check-in claim timed out; continuing chat turn')
        resolve()
      }, REQUEST_TIMEOUT_MS)
    })

    const claimTask = (async () => {
      try {
        const { data } = await checkInServiceClaimDailyCheckIn({
          baseUrl,
          body: {},
          fetch: authedFetch,
          headers: { 'x-airi-client': analyticsSurface() },
          signal: requestController.signal,
          throwOnError: true,
        })
        if (timedOut || requestGeneration !== generation)
          return

        applyClaimOutcome(userId, today, data)
      }
      catch (cause) {
        if (!timedOut && requestGeneration === generation)
          console.warn('Daily check-in claim failed; continuing chat turn', errorMessageFrom(cause) ?? 'Cloud request failed')
      }
    })()

    const task = Promise.race([claimTask, timeoutPromise]).finally(() => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
      controller.signal.removeEventListener('abort', onStoreAbort)
    })

    inFlight = task
    try {
      await task
    }
    finally {
      if (inFlight === task)
        inFlight = null
    }
  }

  /**
   * Claims today's check-in explicitly from the check-in calendar dialog.
   * Unlike `claimBeforeOfficialChat`, it does not skip when `skippedDay` was set earlier
   * and surfaces errors to the caller so the board can display actionable feedback.
   */
  async function claimManually(): Promise<DailyCheckInClaimOutcome | null> {
    if (!signedIn.value)
      return null

    const userId = currentUserId.value
    const today = currentUtcDay()
    const requestGeneration = generation
    const { data } = await checkInServiceClaimDailyCheckIn({
      baseUrl,
      body: {},
      fetch: authedFetch,
      headers: { 'x-airi-client': analyticsSurface() },
      signal: controller.signal,
      throwOnError: true,
    })
    if (requestGeneration !== generation)
      return null

    return applyClaimOutcome(userId, today, data)
  }

  /**
   * Loads the signed-in account's streak summary and claimed UTC days for one month (`yyyy-MM`).
   * Returns `null` when signed out or during rollout while the calendar endpoint is not yet deployed.
   */
  async function fetchCalendar(month?: string, signal?: AbortSignal): Promise<DailyCheckInCalendarData | null> {
    if (!signedIn.value)
      return null

    const userId = currentUserId.value
    const requestGeneration = generation
    const { data, error, response } = await checkInServiceGetDailyCheckInCalendar({
      baseUrl,
      query: month ? { month } : undefined,
      fetch: authedFetch,
      signal,
    })
    if (requestGeneration !== generation)
      return null
    const statusCode = response?.status
    // NOTICE:
    // Client releases can ship before Cloud deploys the new calendar endpoint.
    // Treating HTTP 404 as unavailable avoids surfacing a spurious error banner during staged rollout.
    // Source/context: proj-airi/backend#108 adds GET /v1/checkin/calendar.
    // Removal condition: delete this 404 branch after GET /v1/checkin/calendar is deployed to production Cloud.
    if (statusCode === 404)
      return null
    if (error || !data)
      throw error ?? new Error(`Failed to load check-in calendar (${statusCode ?? 'network error'})`)

    const parsed = parse(calendarResponseSchema, data)
    const today = parsed.today || currentUtcDay()
    const currentStreak = parseProtoInt(parsed.currentStreak)
    if (parsed.claimedToday)
      recordClaimedDay(userId, today)
    updateSummary({
      enabled: parsed.enabled,
      day: today,
      claimedToday: parsed.claimedToday,
      currentStreak,
    })

    return {
      enabled: parsed.enabled,
      month: parsed.month || month || currentUtcMonth(),
      today,
      claimedToday: parsed.claimedToday,
      rewardFlux: parseProtoInt(parsed.rewardFlux),
      budgetRemaining: parsed.budgetRemaining,
      currentStreak,
      longestStreak: parseProtoInt(parsed.longestStreak),
      totalDays: parseProtoInt(parsed.totalDays),
      totalGrantedFlux: parseProtoInt(parsed.totalGrantedFlux),
      lastClaimedDay: parsed.lastClaimedDay,
      baseRewardFlux: parseProtoInt(parsed.baseRewardFlux),
      streakBonusFlux: parseProtoInt(parsed.streakBonusFlux),
      maxRewardFlux: parseProtoInt(parsed.maxRewardFlux),
      nextRewardFlux: parseProtoInt(parsed.nextRewardFlux),
      days: parsed.days
        .filter(item => item.day.length > 0)
        .map(item => ({
          day: item.day,
          grantedFlux: parseProtoInt(item.grantedFlux),
          streakDays: parseProtoInt(item.streakDays),
          claimedAt: item.claimedAt,
        })),
    }
  }

  watch([() => auth.sessionVersion, () => auth.user?.id, signedIn], () => {
    reset()
    syncBadgeVisibility()
  }, { flush: 'sync' })
  watch(() => badgeStore.badge, syncBadgeVisibility, { immediate: true })
  onScopeDispose(reset)

  return {
    recentReward,
    fluxDeltaLabel,
    noticeVisible,
    noticeMuted,
    summary,
    menuEnabled,
    menuClaimedToday,
    menuCurrentStreak,
    ensureStatusLoaded,
    claimBeforeOfficialChat,
    claimManually,
    fetchCalendar,
    dismissNotice,
    muteNotice,
    setNoticeMuted,
  }
})
