<script setup lang="ts">
import type { DailyCheckInCalendarData } from '../../../stores/checkin'
import type { DailyCheckInBoardSurface, DailyCheckInFeedback } from './daily-check-in-board.vue'

import { errorMessageFrom } from '@moeru/std'
import { storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import DailyCheckInBoard from './daily-check-in-board.vue'

import { useAuthStore } from '../../../stores/auth'
import { useCheckInStore } from '../../../stores/checkin'
import { currentUtcMonth, shiftUtcMonth } from '../../../utils/checkin-calendar'

const props = withDefaults(defineProps<{
  /** Defers monthly calendar requests while hosted inside a closed dialog or popover. @default true */
  active?: boolean
  surface?: DailyCheckInBoardSurface
}>(), {
  active: true,
  surface: 'card',
})

const { t } = useI18n()
const authStore = useAuthStore()
const checkInStore = useCheckInStore()
const { isAuthenticated, hasCredentials } = storeToRefs(authStore)
const { noticeMuted } = storeToRefs(checkInStore)

const signedIn = computed(() => isAuthenticated.value && hasCredentials.value)

const month = ref(currentUtcMonth())
const calendar = ref<DailyCheckInCalendarData | null>(null)
const enabled = ref(false)
const loading = ref(false)
const error = ref<string | null>(null)
const claiming = ref(false)
const claimFeedback = ref<DailyCheckInFeedback | null>(null)

let activeController: AbortController | null = null
let loadToken = 0

function abortActiveLoad() {
  if (activeController) {
    activeController.abort()
    activeController = null
  }
}

async function loadCalendar(targetMonth = month.value) {
  if (!signedIn.value || !props.active) {
    abortActiveLoad()
    if (!signedIn.value) {
      calendar.value = null
      enabled.value = false
      error.value = null
    }
    loading.value = false
    return
  }

  abortActiveLoad()
  const controller = new AbortController()
  activeController = controller
  const currentToken = ++loadToken
  loading.value = true
  error.value = null

  try {
    const data = await checkInStore.fetchCalendar(targetMonth, controller.signal)
    if (currentToken !== loadToken)
      return
    if (!data || !data.enabled) {
      calendar.value = null
      enabled.value = false
      return
    }
    enabled.value = true
    month.value = data.month
    calendar.value = data
  }
  catch (cause) {
    if (currentToken !== loadToken || controller.signal.aborted)
      return
    if (enabled.value || props.surface !== 'card')
      error.value = errorMessageFrom(cause) ?? t('settings.pages.flux.checkIn.loadError')
  }
  finally {
    if (currentToken === loadToken)
      loading.value = false
  }
}

async function handleClaim() {
  if (claiming.value)
    return
  claiming.value = true
  claimFeedback.value = null
  try {
    const outcome = await checkInStore.claimManually()
    if (!outcome)
      return

    if (outcome.status === 'claimed') {
      claimFeedback.value = {
        tone: 'success',
        text: outcome.currentStreak > 0
          ? t('settings.pages.flux.checkIn.claimSuccessWithStreak', { amount: outcome.grantedFlux, streak: outcome.currentStreak })
          : t('settings.pages.flux.checkIn.claimSuccess', { amount: outcome.grantedFlux }),
      }
      await loadCalendar(month.value)
      return
    }

    if (outcome.status === 'already_claimed') {
      await loadCalendar(month.value)
      return
    }

    if (outcome.status === 'email_unverified') {
      claimFeedback.value = { tone: 'warning', text: t('settings.pages.flux.checkIn.claimEmailUnverified') }
      return
    }

    if (outcome.status === 'budget_exhausted') {
      claimFeedback.value = { tone: 'warning', text: t('settings.pages.flux.checkIn.budgetReached') }
      await loadCalendar(month.value)
      return
    }

    if (outcome.status === 'cap_reached') {
      claimFeedback.value = { tone: 'warning', text: t('settings.pages.flux.checkIn.claimCapReached') }
      await loadCalendar(month.value)
      return
    }

    claimFeedback.value = { tone: 'warning', text: t('settings.pages.flux.checkIn.claimUnavailable') }
  }
  catch (cause) {
    claimFeedback.value = {
      tone: 'danger',
      text: errorMessageFrom(cause) ?? t('settings.pages.flux.checkIn.claimError'),
    }
  }
  finally {
    claiming.value = false
  }
}

function handlePrevMonth() {
  const next = shiftUtcMonth(month.value, -1)
  month.value = next
  void loadCalendar(next)
}

function handleNextMonth() {
  const todayMonth = calendar.value?.today?.slice(0, 7) || currentUtcMonth()
  if (month.value >= todayMonth)
    return
  const next = shiftUtcMonth(month.value, 1)
  month.value = next
  void loadCalendar(next)
}

function handleJumpToday() {
  const todayMonth = calendar.value?.today?.slice(0, 7) || currentUtcMonth()
  month.value = todayMonth
  void loadCalendar(todayMonth)
}

watch([signedIn, () => authStore.user?.id, () => props.active], ([, , isActive]) => {
  if (!isActive)
    return
  claimFeedback.value = null
  month.value = currentUtcMonth()
  void loadCalendar(month.value)
}, { immediate: true })

onScopeDispose(abortActiveLoad)

const shouldRenderBoard = computed(() => (
  props.surface === 'card'
    ? enabled.value
    : loading.value || enabled.value || error.value !== null
))
</script>

<template>
  <DailyCheckInBoard
    v-if="shouldRenderBoard"
    :calendar="calendar"
    :month="month"
    :surface="props.surface"
    :loading="loading"
    :error="error"
    :claiming="claiming"
    :claim-feedback="claimFeedback"
    :notice-muted="noticeMuted"
    @prev-month="handlePrevMonth"
    @next-month="handleNextMonth"
    @jump-today="handleJumpToday"
    @claim="handleClaim"
    @retry="loadCalendar(month)"
    @update:notice-muted="checkInStore.setNoticeMuted($event)"
  />
</template>
