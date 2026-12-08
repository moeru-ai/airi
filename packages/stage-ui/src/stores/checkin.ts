import type {} from 'pinia-plugin-synced'

import { utc } from '@date-fns/utc'
import { errorMessageFrom } from '@moeru/std'
import { checkInServiceClaimDailyCheckIn } from '@proj-airi/cloud-client'
import { useLocalStorage } from '@vueuse/core'
import { format } from 'date-fns'
import { defineStore } from 'pinia'
import { number, object, optional, parse, picklist, string, union } from 'valibot'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { authedFetch } from '../libs/auth-fetch'
import { getCloudUrl } from '../libs/server'
import { useAuthStore } from './auth'

/** Keep pre-send check-in fast so auth refresh or Cloud latency never stalls an official chat turn. */
const REQUEST_TIMEOUT_MS = 3_000
/** Keep the `+N` indicator visible beside the Flux number long enough to notice. */
const BADGE_DURATION_MS = 8_000
const CLAIMED_DAY_STORAGE_KEY = 'airi:daily-checkin:claimed-day'
const NOTICE_MUTED_STORAGE_KEY = 'airi:daily-checkin:notice-muted'

const protoInt64Schema = union([string(), number()])

const claimResponseSchema = object({
  status: picklist([
    'claimed',
    'already_claimed',
    'disabled',
    'email_unverified',
    'budget_exhausted',
    'cap_reached',
    'ineligible',
  ]),
  day: optional(string(), ''),
  rewardFlux: optional(protoInt64Schema, '0'),
  grantedFlux: optional(protoInt64Schema, '0'),
  balance: optional(protoInt64Schema, '0'),
  transactionId: optional(string(), ''),
  claimedAt: optional(string(), ''),
})

export interface DailyCheckInReward {
  amount: number
  day: string
}

export interface DailyCheckInBadgeState {
  userId: string
  amount: number
  day: string
  expiresAt: number
}

function parseProtoInt(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/** Formats the current UTC date as `yyyy-MM-dd` to match Cloud's daily check-in key. */
export function currentUtcDay(date: Date = new Date()): string {
  return format(utc(date), 'yyyy-MM-dd')
}

export interface DailyCheckInNoticeState {
  userId: string
  amount: number
  day: string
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
 * - `skippedDay` suppresses repeated calls during the same session when Cloud
 *   reports the campaign disabled, budget exhausted, or the account ineligible.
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

  const persistenceOptions = { listenToStorageChanges: false }
  const claimedDays = useLocalStorage<Record<string, string>>(CLAIMED_DAY_STORAGE_KEY, {}, persistenceOptions)
  const noticeMuted = useLocalStorage<boolean>(NOTICE_MUTED_STORAGE_KEY, false, persistenceOptions)

  const badgeVisible = shallowRef(false)
  const badgeAmount = shallowRef(0)
  const skippedDay = shallowRef('')

  const signedIn = computed(() => auth.isAuthenticated && auth.hasCredentials)
  const currentUserId = computed(() => auth.user?.id ?? '')

  // A snapshot of another account never shows, so an account switch needs no write to synced state.
  const recentReward = computed<DailyCheckInReward | null>(() => {
    const notice = badgeStore.notice
    if (!signedIn.value || !notice || notice.userId !== currentUserId.value)
      return null
    return { amount: notice.amount, day: notice.day }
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

  let generation = 0
  let controller = new AbortController()
  let inFlight: Promise<void> | null = null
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
    clearBadgeTimer()
    badgeVisible.value = false
    badgeAmount.value = 0
    skippedDay.value = ''
  }

  function recordClaimedDay(userId: string, day: string) {
    if (!userId || !day)
      return
    claimedDays.value = { ...claimedDays.value, [userId]: day }
  }

  function showReward(userId: string, amount: number, day: string) {
    badgeStore.publishNotice({ userId, amount, day })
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
          signal: requestController.signal,
          throwOnError: true,
        })
        if (timedOut || requestGeneration !== generation)
          return

        const parsed = parse(claimResponseSchema, data)
        const day = parsed.day || today
        const grantedFlux = parseProtoInt(parsed.grantedFlux)
        const balance = parseProtoInt(parsed.balance)

        if (parsed.status === 'claimed') {
          recordClaimedDay(userId, day)
          if (grantedFlux > 0) {
            auth.credits = balance
            showReward(userId, grantedFlux, day)
            void auth.updateCredits()
          }
          return
        }

        if (parsed.status === 'already_claimed' || parsed.status === 'cap_reached') {
          recordClaimedDay(userId, day)
          return
        }

        skippedDay.value = day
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
    claimBeforeOfficialChat,
    dismissNotice,
    muteNotice,
  }
})
