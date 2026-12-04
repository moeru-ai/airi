import { errorMessageFrom } from '@moeru/std'
import { checkInServiceClaimDailyCheckIn } from '@proj-airi/cloud-client'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { number, object, optional, parse, picklist, string, union } from 'valibot'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import { authedFetch } from '../libs/auth-fetch'
import { getCloudUrl } from '../libs/server'
import { useAuthStore } from './auth'

/** Keep pre-send check-in fast so Cloud latency never stalls an official chat turn. */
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

function parseProtoInt(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

function currentUtcDay(): string {
  return new Date().toISOString().slice(0, 10)
}

/**
 * Owns daily Flux check-in state for the signed-in account.
 *
 * State model:
 * - `claimedDays` persists the last claimed UTC day per account ID so subsequent
 *   messages on the same day skip the Cloud request.
 * - `skippedDay` suppresses repeated calls during the same session when Cloud
 *   reports the campaign disabled, budget exhausted, or the account ineligible.
 * - `recentReward` drives both the transient `+N` badge on Flux entry points
 *   and the lightweight chat bubble. Dismissing or muting the bubble leaves
 *   the Flux `+N` badge intact.
 */
export const useCheckInStore = defineStore('daily-checkin', () => {
  const auth = useAuthStore()
  const baseUrl = getCloudUrl()

  const claimedDays = useLocalStorage<Record<string, string>>(CLAIMED_DAY_STORAGE_KEY, {})
  const noticeMuted = useLocalStorage<boolean>(NOTICE_MUTED_STORAGE_KEY, false)

  const recentReward = shallowRef<DailyCheckInReward | null>(null)
  const noticeDismissed = shallowRef(false)
  const badgeVisible = shallowRef(false)
  const skippedDay = shallowRef('')

  const signedIn = computed(() => auth.isAuthenticated && auth.hasCredentials)
  const currentUserId = computed(() => auth.user?.id ?? '')

  const fluxDeltaLabel = computed(() => {
    if (!badgeVisible.value || !recentReward.value || recentReward.value.amount <= 0)
      return null
    return `+${recentReward.value.amount}`
  })

  const noticeVisible = computed(() => (
    recentReward.value !== null
    && recentReward.value.amount > 0
    && !noticeDismissed.value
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

  function reset() {
    generation++
    controller.abort()
    controller = new AbortController()
    inFlight = null
    clearBadgeTimer()
    recentReward.value = null
    noticeDismissed.value = false
    badgeVisible.value = false
    skippedDay.value = ''
  }

  function recordClaimedDay(userId: string, day: string) {
    if (!userId || !day)
      return
    claimedDays.value = { ...claimedDays.value, [userId]: day }
  }

  function showReward(amount: number, day: string) {
    recentReward.value = { amount, day }
    noticeDismissed.value = false
    badgeVisible.value = true
    clearBadgeTimer()
    badgeTimer = setTimeout(() => {
      badgeVisible.value = false
      badgeTimer = undefined
    }, BADGE_DURATION_MS)
  }

  function dismissNotice() {
    noticeDismissed.value = true
  }

  function muteNotice() {
    noticeMuted.value = true
    noticeDismissed.value = true
  }

  /**
   * Attempts a daily check-in before sending an official-provider chat message.
   * Failures never throw so chat remains usable when Cloud is unreachable.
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
    const task = (async () => {
      try {
        const { data } = await checkInServiceClaimDailyCheckIn({
          baseUrl,
          body: {},
          fetch: authedFetch,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
          throwOnError: true,
        })
        if (requestGeneration !== generation)
          return

        const parsed = parse(claimResponseSchema, data)
        const day = parsed.day || today
        const grantedFlux = parseProtoInt(parsed.grantedFlux)
        const balance = parseProtoInt(parsed.balance)

        if (parsed.status === 'claimed') {
          recordClaimedDay(userId, day)
          if (grantedFlux > 0) {
            auth.credits = balance
            showReward(grantedFlux, day)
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
        if (requestGeneration === generation)
          console.warn('Daily check-in claim failed; continuing chat turn', errorMessageFrom(cause) ?? 'Cloud request failed')
      }
    })()

    inFlight = task
    try {
      await task
    }
    finally {
      if (inFlight === task)
        inFlight = null
    }
  }

  watch([() => auth.sessionVersion, () => auth.user?.id, signedIn], reset, { flush: 'sync' })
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
