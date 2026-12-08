<script setup lang="ts">
import type { DailyCheckInCalendarData } from '../../../stores/checkin'
import type { DailyCheckInCalendarEntry } from '../../../utils/checkin-calendar'

import { Alert, BasicButton, Button, FieldCheckbox, IconButton, Skeleton } from '@proj-airi/ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import {
  buildCheckInCalendarGrid,
  currentUtcMonth,
  formatUtcMonthLabel,
  getWeekdayShortLabels,
} from '../../../utils/checkin-calendar'

export interface DailyCheckInFeedback {
  tone: 'success' | 'warning' | 'danger'
  text: string
}

export type DailyCheckInBoardSurface = 'card' | 'dialog' | 'popover'

const props = withDefaults(defineProps<{
  calendar: DailyCheckInCalendarData | null
  month: string
  surface?: DailyCheckInBoardSurface
  loading?: boolean
  error?: string | null
  claiming?: boolean
  claimFeedback?: DailyCheckInFeedback | null
  noticeMuted?: boolean
}>(), {
  surface: 'card',
  loading: false,
  error: null,
  claiming: false,
  claimFeedback: null,
  noticeMuted: false,
})

const emit = defineEmits<{
  'prevMonth': []
  'nextMonth': []
  'jumpToday': []
  'claim': []
  'retry': []
  'update:noticeMuted': [muted: boolean]
}>()

const { t, locale } = useI18n()

const selectedEntry = ref<DailyCheckInCalendarEntry | null>(null)

const numberFormat = computed(() => new Intl.NumberFormat(locale.value))

const activeTodayMonth = computed(() => {
  const today = props.calendar?.today
  return today && today.length >= 7 ? today.slice(0, 7) : currentUtcMonth()
})

const isCurrentMonth = computed(() => props.month >= activeTodayMonth.value)

const monthLabel = computed(() => formatUtcMonthLabel(props.month, locale.value))

const weekdayLabels = computed(() => getWeekdayShortLabels(locale.value, 1))

const calendarCells = computed(() => {
  if (!props.calendar)
    return []
  return buildCheckInCalendarGrid(props.month, props.calendar.today, props.calendar.days, 1)
})

const showChatNotice = computed({
  get: () => !props.noticeMuted,
  set: (value: boolean) => emit('update:noticeMuted', !value),
})

const claimButtonLabel = computed(() => {
  const reward = props.calendar?.rewardFlux ?? 0
  if (reward > 0)
    return t('settings.pages.flux.checkIn.claimActionWithAmount', { amount: numberFormat.value.format(reward) })
  return t('settings.pages.flux.checkIn.claimAction')
})

const tileSurfaceClass = computed(() => (
  props.surface === 'card'
    ? 'bg-white/85 dark:bg-neutral-800/70'
    : 'bg-neutral-100/80 dark:bg-neutral-800/65'
))

const statsGridClass = computed(() => (
  props.surface === 'popover'
    ? 'grid grid-cols-2 gap-2'
    : 'grid grid-cols-2 gap-2.5 sm:grid-cols-4'
))

watch(() => props.calendar?.days, (days, prevDays) => {
  if (!days || days.length === 0) {
    selectedEntry.value = null
    return
  }
  const latest = days[days.length - 1] ?? null
  const addedNewDay = prevDays !== undefined && days.length > prevDays.length
  if (addedNewDay) {
    selectedEntry.value = latest
    return
  }
  const existing = selectedEntry.value
  const match = existing ? days.find(item => item.day === existing.day) : undefined
  selectedEntry.value = match ?? latest
}, { immediate: true })

function formatDayDetail(entry: DailyCheckInCalendarEntry): string {
  if (entry.streakDays > 0) {
    return t('settings.pages.flux.checkIn.dayDetailWithStreak', {
      day: entry.day,
      amount: numberFormat.value.format(entry.grantedFlux),
      streak: numberFormat.value.format(entry.streakDays),
    })
  }
  return t('settings.pages.flux.checkIn.dayDetail', {
    day: entry.day,
    amount: numberFormat.value.format(entry.grantedFlux),
  })
}
</script>

<template>
  <section
    data-testid="daily-checkin-board"
    :class="[
      'flex flex-col',
      props.surface === 'card'
        ? 'gap-4 rounded-2xl p-5 bg-neutral-50 dark:bg-neutral-900'
        : props.surface === 'popover'
          ? 'gap-3 p-2.5'
          : 'gap-3.5',
    ]"
  >
    <div :class="['flex flex-wrap items-center justify-between gap-2.5']">
      <div :class="['min-w-0 flex flex-col gap-0.5']">
        <div v-if="props.surface !== 'dialog'" :class="['flex items-center gap-2']">
          <span
            aria-hidden="true"
            :class="['i-solar:bolt-bold-duotone size-4.5 shrink-0', 'text-primary-500 dark:text-primary-400']"
          />
          <h2 :class="['text-base font-medium leading-tight', 'text-neutral-900 dark:text-neutral-50']">
            {{ t('settings.pages.flux.checkIn.title') }}
          </h2>
        </div>
        <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.flux.checkIn.resetHint') }}
        </p>
      </div>

      <div v-if="calendar" :class="['flex shrink-0 items-center gap-2']">
        <span
          v-if="calendar.claimedToday"
          data-testid="daily-checkin-claimed-badge"
          :class="[
            'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium',
            'bg-primary-500/12 text-primary-700 dark:bg-primary-400/15 dark:text-primary-200',
          ]"
        >
          <span aria-hidden="true" :class="['i-solar:check-circle-bold size-3.5']" />
          {{ t('settings.pages.flux.checkIn.claimedToday') }}
        </span>
        <Button
          v-else-if="calendar.budgetRemaining"
          data-testid="daily-checkin-claim-button"
          color="primary"
          variant="primary"
          size="sm"
          icon="i-solar:bolt-bold-duotone"
          :loading="claiming"
          :label="claimButtonLabel"
          @click="emit('claim')"
        />
        <span
          v-else
          :class="[
            'inline-flex items-center rounded-full px-3 py-1.5 text-xs',
            'bg-neutral-200/70 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400',
          ]"
        >
          {{ t('settings.pages.flux.checkIn.budgetReached') }}
        </span>
      </div>
    </div>

    <Alert
      v-if="claimFeedback"
      :tone="claimFeedback.tone"
      live="polite"
    >
      {{ claimFeedback.text }}
    </Alert>

    <Alert
      v-if="error"
      tone="danger"
      live="polite"
    >
      <div :class="['flex flex-wrap items-center justify-between gap-2']">
        <span>{{ error }}</span>
        <Button
          size="sm"
          variant="secondary"
          :label="t('settings.pages.flux.checkIn.retry')"
          @click="emit('retry')"
        />
      </div>
    </Alert>

    <!-- Initial loading skeleton matches the final 4-stat grid and 7-column calendar layout. -->
    <template v-if="loading && !calendar">
      <div :class="statsGridClass" aria-busy="true">
        <Skeleton v-for="i in 4" :key="i" :class="['h-16 rounded-xl']" />
      </div>
      <div :class="['flex flex-col gap-3 rounded-xl p-3.5', tileSurfaceClass]" aria-busy="true">
        <div :class="['flex items-center justify-between']">
          <Skeleton :class="['h-5 w-32 rounded-md']" />
          <div :class="['flex items-center gap-1.5']">
            <Skeleton :class="['size-7 rounded-lg']" />
            <Skeleton :class="['size-7 rounded-lg']" />
          </div>
        </div>
        <div :class="['grid grid-cols-7 gap-1']">
          <Skeleton v-for="i in 35" :key="i" :class="['h-9 rounded-lg']" />
        </div>
      </div>
    </template>

    <template v-else-if="calendar">
      <div :class="statsGridClass">
        <div
          data-testid="daily-checkin-current-streak"
          :class="['flex flex-col gap-1 rounded-xl px-3 py-2.5', tileSurfaceClass]"
        >
          <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.flux.checkIn.stats.currentStreak') }}
          </span>
          <div :class="['flex items-baseline gap-1.5']">
            <span
              aria-hidden="true"
              :class="[
                'i-solar:fire-bold-duotone size-4 shrink-0 self-center',
                calendar.currentStreak > 0 ? 'text-primary-500 dark:text-primary-400' : 'text-neutral-400 dark:text-neutral-500',
              ]"
            />
            <span :class="['text-xl font-semibold leading-none tabular-nums', 'text-neutral-900 dark:text-neutral-50']">
              {{ numberFormat.format(calendar.currentStreak) }}
            </span>
            <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.flux.checkIn.stats.daysUnit') }}
            </span>
          </div>
        </div>

        <div
          data-testid="daily-checkin-longest-streak"
          :class="['flex flex-col gap-1 rounded-xl px-3 py-2.5', tileSurfaceClass]"
        >
          <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.flux.checkIn.stats.longestStreak') }}
          </span>
          <div :class="['flex items-baseline gap-1.5']">
            <span :class="['text-xl font-semibold leading-none tabular-nums', 'text-neutral-900 dark:text-neutral-50']">
              {{ numberFormat.format(calendar.longestStreak) }}
            </span>
            <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.flux.checkIn.stats.daysUnit') }}
            </span>
          </div>
        </div>

        <div
          data-testid="daily-checkin-total-days"
          :class="['flex flex-col gap-1 rounded-xl px-3 py-2.5', tileSurfaceClass]"
        >
          <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.flux.checkIn.stats.totalDays') }}
          </span>
          <div :class="['flex items-baseline gap-1.5']">
            <span :class="['text-xl font-semibold leading-none tabular-nums', 'text-neutral-900 dark:text-neutral-50']">
              {{ numberFormat.format(calendar.totalDays) }}
            </span>
            <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.flux.checkIn.stats.daysUnit') }}
            </span>
          </div>
        </div>

        <div
          data-testid="daily-checkin-total-flux"
          :class="['flex flex-col gap-1 rounded-xl px-3 py-2.5', tileSurfaceClass]"
        >
          <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.flux.checkIn.stats.totalFlux') }}
          </span>
          <div :class="['flex items-baseline gap-1.5']">
            <span :class="['text-xl font-semibold leading-none tabular-nums', 'text-neutral-900 dark:text-neutral-50']">
              {{ numberFormat.format(calendar.totalGrantedFlux) }}
            </span>
            <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              Flux
            </span>
          </div>
        </div>
      </div>

      <div
        data-testid="daily-checkin-calendar"
        :class="['flex flex-col gap-3 rounded-xl p-3.5', tileSurfaceClass]"
      >
        <div :class="['flex items-center justify-between gap-2']">
          <div :class="['flex items-center gap-2']">
            <span aria-hidden="true" :class="['i-solar:calendar-linear size-4', 'text-neutral-500 dark:text-neutral-400']" />
            <span data-testid="daily-checkin-month-label" :class="['text-sm font-medium', 'text-neutral-900 dark:text-neutral-100']">
              {{ monthLabel }}
            </span>
            <span
              v-if="loading"
              aria-hidden="true"
              :class="['i-svg-spinners:90-ring-with-bg size-3.5 text-primary-500']"
            />
          </div>

          <div :class="['flex items-center gap-1']">
            <BasicButton
              v-if="!isCurrentMonth"
              size="unset"
              :label="t('settings.pages.flux.checkIn.todayButton')"
              :class="[
                'rounded-lg px-2 py-1 text-xs font-medium',
                'text-primary-600 hover:bg-primary-500/10 dark:text-primary-400',
                'focus-visible:outline-2 focus-visible:outline-primary-500',
              ]"
              @click="emit('jumpToday')"
            />
            <IconButton
              :aria-label="t('settings.pages.flux.checkIn.previousMonth')"
              :title="t('settings.pages.flux.checkIn.previousMonth')"
              :class="[
                'size-7 rounded-lg',
                'text-neutral-600 hover:bg-neutral-200/70 dark:text-neutral-300 dark:hover:bg-neutral-700/70',
              ]"
              @click="emit('prevMonth')"
            >
              <span aria-hidden="true" :class="['i-solar:alt-arrow-left-linear size-4']" />
            </IconButton>
            <IconButton
              :disabled="isCurrentMonth"
              :aria-label="t('settings.pages.flux.checkIn.nextMonth')"
              :title="t('settings.pages.flux.checkIn.nextMonth')"
              :class="[
                'size-7 rounded-lg',
                isCurrentMonth
                  ? 'cursor-not-allowed opacity-35 text-neutral-400 dark:text-neutral-500'
                  : 'text-neutral-600 hover:bg-neutral-200/70 dark:text-neutral-300 dark:hover:bg-neutral-700/70',
              ]"
              @click="emit('nextMonth')"
            >
              <span aria-hidden="true" :class="['i-solar:alt-arrow-right-linear size-4']" />
            </IconButton>
          </div>
        </div>

        <div :class="['grid grid-cols-7 gap-1 text-center text-[11px] font-medium', 'text-neutral-400 dark:text-neutral-500']">
          <span v-for="(weekday, index) in weekdayLabels" :key="index">
            {{ weekday }}
          </span>
        </div>

        <div :class="['grid grid-cols-7 gap-1']">
          <template v-for="cell in calendarCells" :key="cell.day">
            <BasicButton
              v-if="cell.inMonth && cell.claimed"
              size="unset"
              :title="formatDayDetail(cell.claimed)"
              :aria-label="formatDayDetail(cell.claimed)"
              :aria-pressed="selectedEntry?.day === cell.day"
              :data-testid="`checkin-day-${cell.day}`"
              :class="[
                'h-9 w-full rounded-lg px-0! py-0! text-xs tabular-nums transition-colors',
                'focus-visible:outline-2 focus-visible:outline-primary-500',
                cell.isToday
                  ? 'bg-primary-500 text-white font-semibold hover:bg-primary-600 dark:bg-primary-500 dark:hover:bg-primary-400'
                  : selectedEntry?.day === cell.day
                    ? 'bg-primary-500/25 text-primary-800 font-semibold dark:bg-primary-400/30 dark:text-primary-100'
                    : 'bg-primary-500/12 text-primary-700 font-medium hover:bg-primary-500/20 dark:bg-primary-400/15 dark:text-primary-200 dark:hover:bg-primary-400/25',
              ]"
              @click="selectedEntry = cell.claimed"
            >
              <span :class="['flex flex-col items-center justify-center gap-0.5']">
                <span :class="['leading-none']">{{ cell.dayOfMonth }}</span>
                <span
                  aria-hidden="true"
                  :class="[
                    'size-1 rounded-full',
                    cell.isToday ? 'bg-white' : 'bg-primary-500 dark:bg-primary-300',
                  ]"
                />
              </span>
            </BasicButton>
            <div
              v-else
              :class="[
                'h-9 flex flex-col items-center justify-center rounded-lg text-xs tabular-nums select-none',
                !cell.inMonth
                  ? 'text-neutral-300 dark:text-neutral-600'
                  : cell.isToday
                    ? 'bg-neutral-200/80 text-neutral-900 font-semibold dark:bg-neutral-700/80 dark:text-neutral-50'
                    : cell.isFuture
                      ? 'text-neutral-400/60 dark:text-neutral-600'
                      : 'text-neutral-600 dark:text-neutral-400',
              ]"
            >
              <span :class="['leading-none']">{{ cell.dayOfMonth }}</span>
            </div>
          </template>
        </div>

        <div
          :class="[
            'flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs',
            props.surface === 'card'
              ? 'bg-neutral-50 text-neutral-600 dark:bg-neutral-900/60 dark:text-neutral-300'
              : 'bg-white/75 text-neutral-600 dark:bg-neutral-900/65 dark:text-neutral-300',
          ]"
        >
          <template v-if="selectedEntry">
            <span aria-hidden="true" :class="['i-solar:bolt-bold-duotone size-3.5 shrink-0', 'text-primary-500 dark:text-primary-400']" />
            <span data-testid="daily-checkin-selected-detail" :class="['tabular-nums']">
              {{ formatDayDetail(selectedEntry) }}
            </span>
          </template>
          <span v-else :class="['text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.flux.checkIn.emptyMonth') }}
          </span>
        </div>
      </div>

      <div :class="['rounded-xl px-3.5 py-3', tileSurfaceClass]">
        <FieldCheckbox
          v-model="showChatNotice"
          :label="t('settings.pages.flux.checkIn.showChatNotice')"
          :description="t('settings.pages.flux.checkIn.showChatNoticeHint')"
        />
      </div>
    </template>
  </section>
</template>
