<script setup lang="ts">
import type { DateValue } from 'reka-ui'

import type { DailyCheckInCalendarData } from '../../../stores/checkin'
import type { DailyCheckInCalendarEntry } from '../../../utils/checkin-calendar'

import { Alert, Button, Skeleton } from '@proj-airi/ui'
import {
  CalendarCell,
  CalendarCellTrigger,
  CalendarGrid,
  CalendarGridBody,
  CalendarGridHead,
  CalendarGridRow,
  CalendarHeadCell,
  CalendarHeader,
  CalendarHeading,
  CalendarNext,
  CalendarPrev,
  CalendarRoot,
  SwitchRoot,
  SwitchThumb,
} from 'reka-ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { currentUtcMonth } from '../../../utils/checkin-calendar'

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
  surface: 'dialog',
  loading: false,
  error: null,
  claiming: false,
  claimFeedback: null,
  noticeMuted: false,
})

const emit = defineEmits<{
  'changeMonth': [month: string]
  'claim': []
  'retry': []
  'update:noticeMuted': [muted: boolean]
}>()

const { t, locale } = useI18n()

const placeholder = ref<DateValue>()

const numberFormat = computed(() => new Intl.NumberFormat(locale.value))

const activeToday = computed(() => props.calendar?.today || '')

/**
 * The first load shows the skeleton of the board. It is drawn in the same rows as the board, and each placeholder takes
 * the size of its element, so the board keeps its height when the data comes, and a popover stays where it opened.
 */
const skeleton = computed(() => !props.calendar)

const activeTodayMonth = computed(() => (
  activeToday.value.length >= 7 ? activeToday.value.slice(0, 7) : currentUtcMonth()
))

const isCurrentMonth = computed(() => props.month >= activeTodayMonth.value)

const maxDateValue = computed<DateValue | undefined>(() => {
  const base = placeholder.value
  if (!base)
    return undefined
  return setDateValueIso(base, activeToday.value || `${activeTodayMonth.value}-01`)
})

const claimedByDay = computed(() => {
  const map = new Map<string, DailyCheckInCalendarEntry>()
  for (const entry of props.calendar?.days ?? [])
    map.set(entry.day, entry)
  return map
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

const summaryMeta = computed(() => {
  if (!props.calendar)
    return ''
  return t('settings.pages.flux.checkIn.summaryMeta', {
    longest: numberFormat.value.format(props.calendar.longestStreak),
    total: numberFormat.value.format(props.calendar.totalDays),
    flux: numberFormat.value.format(props.calendar.totalGrantedFlux),
  })
})

const streakBonusHint = computed(() => {
  const cal = props.calendar
  if (!cal || cal.streakBonusFlux <= 0)
    return ''
  const bonus = numberFormat.value.format(cal.streakBonusFlux)
  const next = numberFormat.value.format(cal.nextRewardFlux || cal.rewardFlux)
  if (cal.maxRewardFlux > 0) {
    const max = numberFormat.value.format(cal.maxRewardFlux)
    if (cal.claimedToday && cal.nextRewardFlux >= cal.maxRewardFlux) {
      return t('settings.pages.flux.checkIn.streakBonusMaxed', { max })
    }
    if (cal.claimedToday) {
      return t('settings.pages.flux.checkIn.streakBonusTomorrowCapped', { next, bonus, max })
    }
    return t('settings.pages.flux.checkIn.streakBonusRuleCapped', { bonus, max, next })
  }
  if (cal.claimedToday) {
    return t('settings.pages.flux.checkIn.streakBonusTomorrow', { next, bonus })
  }
  return t('settings.pages.flux.checkIn.streakBonusRule', { bonus, next })
})

function formatPlaceholderMonth(value: DateValue): string {
  return `${String(value.year).padStart(4, '0')}-${String(value.month).padStart(2, '0')}`
}

function setDateValueIso(base: DateValue, isoDate: string): DateValue {
  const [yearText, monthText, dayText] = isoDate.split('-')
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText ?? '1')
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12)
    return base
  return base.set({ year, month, day: Number.isInteger(day) && day >= 1 && day <= 31 ? day : 1 })
}

function syncPlaceholderToMonth(targetMonth: string) {
  const current = placeholder.value
  if (!current || formatPlaceholderMonth(current) === targetMonth)
    return
  placeholder.value = setDateValueIso(current, `${targetMonth}-01`)
}

watch(() => props.month, (nextMonth) => {
  syncPlaceholderToMonth(nextMonth)
})

function handlePlaceholderUpdate(next: DateValue) {
  const nextMonth = formatPlaceholderMonth(next)
  if (nextMonth > activeTodayMonth.value) {
    syncPlaceholderToMonth(activeTodayMonth.value)
    return
  }
  placeholder.value = next
  if (nextMonth !== props.month)
    emit('changeMonth', nextMonth)
}

function syncInitialMonthFromGrid(gridMonth: DateValue | undefined) {
  if (!gridMonth || placeholder.value)
    return
  placeholder.value = formatPlaceholderMonth(gridMonth) === props.month
    ? gridMonth
    : setDateValueIso(gridMonth, `${props.month}-01`)
}

function dayIsoKey(date: DateValue): string {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`
}

function formatDayTooltip(dayKey: string): string | undefined {
  const entry = claimedByDay.value.get(dayKey)
  if (!entry)
    return undefined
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
      'flex flex-col gap-4',
      props.surface === 'card'
        ? 'rounded-2xl p-5 bg-neutral-50 dark:bg-neutral-900'
        : props.surface === 'popover'
          ? 'p-3'
          : '',
    ]"
  >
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

    <template v-if="calendar || loading">
      <!-- Focal streak summary + primary check-in action. While the skeleton shows, bars cover the lines of the text. -->
      <div :class="['flex items-center justify-between gap-3']" :aria-busy="skeleton ? 'true' : undefined">
        <div :class="['min-w-0 flex flex-col gap-1']">
          <div data-testid="daily-checkin-current-streak" :class="['relative flex items-baseline gap-1.5']">
            <span
              aria-hidden="true"
              :class="[
                'i-solar:fire-bold-duotone size-5 shrink-0 self-center',
                calendar && calendar.currentStreak > 0 ? 'text-primary-500 dark:text-primary-400' : 'text-neutral-400 dark:text-neutral-500',
                skeleton ? 'invisible' : '',
              ]"
            />
            <span :class="['text-2xl font-semibold leading-none tabular-nums', 'text-neutral-900 dark:text-neutral-50', skeleton ? 'invisible' : '']">
              {{ numberFormat.format(calendar?.currentStreak ?? 0) }}
            </span>
            <span :class="['text-xs font-medium', 'text-neutral-500 dark:text-neutral-400', skeleton ? 'invisible' : '']">
              {{ t('settings.pages.flux.checkIn.streakHeadlineUnit') }}
            </span>
            <span v-if="skeleton" :class="['absolute inset-y-0 left-0 w-24']"><Skeleton :class="['size-full rounded-lg']" /></span>
          </div>
          <p data-testid="daily-checkin-summary-meta" :class="['relative text-xs tabular-nums', 'text-neutral-500 dark:text-neutral-400']">
            <template v-if="calendar">
              {{ summaryMeta }}
            </template>
            <template v-else>
              &nbsp;<span :class="['absolute inset-y-0 left-0 w-44']"><Skeleton :class="['size-full rounded-md']" /></span>
            </template>
          </p>
          <p
            v-if="streakBonusHint"
            data-testid="daily-checkin-streak-bonus-hint"
            :class="['text-xs tabular-nums', 'text-primary-600 dark:text-primary-300']"
          >
            {{ streakBonusHint }}
          </p>
        </div>

        <div :class="['flex shrink-0 items-center']">
          <Skeleton v-if="!calendar" :class="['h-8 w-28 rounded-lg']" />
          <span
            v-else-if="calendar.claimedToday"
            data-testid="daily-checkin-claimed-badge"
            :class="[
              'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium',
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
            shape="rounded"
            :loading="claiming"
            :label="claimButtonLabel"
            @click="emit('claim')"
          />
          <span
            v-else
            :class="[
              'inline-flex items-center rounded-full px-2.5 py-1 text-xs',
              'bg-neutral-200/70 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400',
            ]"
          >
            {{ t('settings.pages.flux.checkIn.budgetReached') }}
          </span>
        </div>
      </div>

      <!-- Reka UI Calendar primitive provides full keyboard navigation and accessible grid semantics. -->
      <CalendarRoot
        v-slot="{ grid, weekDays }"
        data-testid="daily-checkin-calendar"
        :placeholder="placeholder"
        :max-value="maxDateValue"
        :locale="locale"
        :week-starts-on="1"
        weekday-format="short"
        readonly
        fixed-weeks
        :class="['flex flex-col gap-2.5']"
        @update:placeholder="handlePlaceholderUpdate"
      >
        <CalendarHeader :class="['flex items-center justify-between gap-2']">
          <Skeleton v-if="skeleton" :class="['size-7 rounded-full']" />
          <CalendarPrev
            v-else
            :aria-label="t('settings.pages.flux.checkIn.previousMonth')"
            :title="t('settings.pages.flux.checkIn.previousMonth')"
            :class="[
              'size-7 inline-flex items-center justify-center rounded-full transition-colors',
              'text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-900',
              'dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100',
              'focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
          >
            <span aria-hidden="true" :class="['i-solar:alt-arrow-left-linear size-4']" />
          </CalendarPrev>

          <Skeleton v-if="skeleton" :class="['h-4 w-24 rounded-md']" />
          <div v-else :class="['flex items-center gap-1.5']">
            <CalendarHeading
              data-testid="daily-checkin-month-label"
              :class="['text-sm font-medium', 'text-neutral-900 dark:text-neutral-100']"
            />
            <span
              v-if="loading"
              aria-hidden="true"
              :class="['i-svg-spinners:90-ring-with-bg size-3.5 text-primary-500']"
            />
          </div>

          <Skeleton v-if="skeleton" :class="['size-7 rounded-full']" />
          <CalendarNext
            v-else
            :aria-label="t('settings.pages.flux.checkIn.nextMonth')"
            :title="t('settings.pages.flux.checkIn.nextMonth')"
            :class="[
              'size-7 inline-flex items-center justify-center rounded-full transition-colors',
              'focus-visible:outline-2 focus-visible:outline-primary-500',
              isCurrentMonth
                ? 'cursor-not-allowed opacity-30 text-neutral-400 dark:text-neutral-500'
                : 'text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100',
            ]"
          >
            <span aria-hidden="true" :class="['i-solar:alt-arrow-right-linear size-4']" />
          </CalendarNext>
        </CalendarHeader>

        <CalendarGrid
          v-for="monthGrid in grid"
          :key="monthGrid.value.toString()"
          :class="['w-full border-collapse']"
          @vue:mounted="syncInitialMonthFromGrid(monthGrid.value)"
        >
          <CalendarGridHead>
            <CalendarGridRow :class="['grid grid-cols-7 pb-1']">
              <CalendarHeadCell
                v-for="weekday in weekDays"
                :key="weekday"
                :class="['relative text-center text-[11px] font-normal', 'text-neutral-400 dark:text-neutral-500']"
              >
                <span :class="skeleton ? 'invisible' : ''">{{ weekday }}</span>
                <span v-if="skeleton" :class="['absolute inset-y-0 left-1/2 w-4 -translate-x-1/2']"><Skeleton :class="['size-full rounded-sm']" /></span>
              </CalendarHeadCell>
            </CalendarGridRow>
          </CalendarGridHead>

          <CalendarGridBody :class="['grid gap-y-1']">
            <CalendarGridRow
              v-for="(weekDates, rowIndex) in monthGrid.rows"
              :key="`week-${rowIndex}`"
              :class="['grid grid-cols-7 place-items-center']"
            >
              <CalendarCell
                v-for="weekDate in weekDates"
                :key="weekDate.toString()"
                :date="weekDate"
                :class="['flex items-center justify-center']"
              >
                <Skeleton v-if="skeleton" :class="['size-9 rounded-full']" />
                <CalendarCellTrigger
                  v-else
                  :day="weekDate"
                  :month="monthGrid.value"
                  :title="formatDayTooltip(dayIsoKey(weekDate))"
                  :data-testid="claimedByDay.has(dayIsoKey(weekDate)) ? `checkin-day-${dayIsoKey(weekDate)}` : undefined"
                  :class="[
                    'size-9 inline-flex items-center justify-center rounded-full text-xs tabular-nums transition-colors select-none',
                    'focus-visible:outline-2 focus-visible:outline-primary-500',
                    dayIsoKey(weekDate).slice(0, 7) !== props.month
                      ? 'text-neutral-300 dark:text-neutral-700'
                      : dayIsoKey(weekDate) === activeToday && claimedByDay.has(dayIsoKey(weekDate))
                        ? 'bg-primary-500 text-white font-semibold'
                        : claimedByDay.has(dayIsoKey(weekDate))
                          ? 'bg-primary-500/15 text-primary-700 font-medium dark:bg-primary-400/20 dark:text-primary-200'
                          : dayIsoKey(weekDate) === activeToday
                            ? 'bg-neutral-200/80 text-neutral-900 font-semibold dark:bg-neutral-700/80 dark:text-neutral-50'
                            : dayIsoKey(weekDate) > activeToday
                              ? 'text-neutral-400/55 dark:text-neutral-600'
                              : 'text-neutral-600 dark:text-neutral-400',
                  ]"
                >
                  {{ weekDate.day }}
                </CalendarCellTrigger>
              </CalendarCell>
            </CalendarGridRow>
          </CalendarGridBody>
        </CalendarGrid>
      </CalendarRoot>

      <!-- Quiet single-line footer: UTC reset rule + compact chat notice switch. -->
      <div
        :class="[
          'flex items-center justify-between gap-3 pt-3 text-xs',
          'border-t border-neutral-200/60 text-neutral-500 dark:border-neutral-800/70 dark:text-neutral-400',
        ]"
      >
        <span :class="['relative']">
          <span :class="skeleton ? 'invisible' : ''">{{ t('settings.pages.flux.checkIn.resetHint') }}</span>
          <span v-if="skeleton" :class="['absolute inset-0']"><Skeleton :class="['size-full rounded-md']" /></span>
        </span>
        <span v-if="skeleton" :class="['inline-flex items-center gap-2']">
          <span :class="['relative']">
            <span :class="['invisible']">{{ t('settings.pages.flux.checkIn.chatReminderLabel') }}</span>
            <span :class="['absolute inset-0']"><Skeleton :class="['size-full rounded-md']" /></span>
          </span>
          <Skeleton :class="['h-5 w-9 rounded-full']" />
        </span>
        <label v-else :class="['inline-flex cursor-pointer items-center gap-2 select-none']">
          <span>{{ t('settings.pages.flux.checkIn.chatReminderLabel') }}</span>
          <SwitchRoot
            v-model="showChatNotice"
            :aria-label="t('settings.pages.flux.checkIn.chatReminderLabel')"
            :class="[
              'relative h-5 w-9 inline-flex shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200',
              'data-[state=checked]:bg-primary-500 data-[state=unchecked]:bg-neutral-300',
              'dark:data-[state=checked]:bg-primary-500 dark:data-[state=unchecked]:bg-neutral-700',
              'focus-visible:outline-2 focus-visible:outline-primary-500 focus-visible:outline-offset-2',
            ]"
          >
            <SwitchThumb
              :class="[
                'block size-4 rounded-full bg-white shadow-sm transition-transform duration-200',
                'translate-x-0.5 data-[state=checked]:translate-x-4.5',
              ]"
            />
          </SwitchRoot>
        </label>
      </div>
    </template>
  </section>
</template>
