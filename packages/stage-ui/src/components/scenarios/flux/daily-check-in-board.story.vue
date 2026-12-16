<script setup lang="ts">
import type { DailyCheckInCalendarData } from '../../../stores/checkin'

import { ref } from 'vue'

import DailyCheckInBoard from './daily-check-in-board.vue'

const noticeMuted = ref(false)

const claimedTodayData: DailyCheckInCalendarData = {
  enabled: true,
  month: '2026-12',
  today: '2026-12-08',
  claimedToday: true,
  rewardFlux: 5,
  budgetRemaining: true,
  currentStreak: 4,
  longestStreak: 7,
  totalDays: 18,
  totalGrantedFlux: 90,
  lastClaimedDay: '2026-12-08',
  baseRewardFlux: 5,
  streakBonusFlux: 1,
  maxRewardFlux: 30,
  nextRewardFlux: 9,
  days: [
    { day: '2026-12-01', grantedFlux: 5, streakDays: 1, claimedAt: '2026-12-01T08:15:00Z' },
    { day: '2026-12-02', grantedFlux: 5, streakDays: 2, claimedAt: '2026-12-02T09:10:00Z' },
    { day: '2026-12-05', grantedFlux: 5, streakDays: 1, claimedAt: '2026-12-05T10:00:00Z' },
    { day: '2026-12-06', grantedFlux: 5, streakDays: 2, claimedAt: '2026-12-06T08:40:00Z' },
    { day: '2026-12-07', grantedFlux: 5, streakDays: 3, claimedAt: '2026-12-07T07:55:00Z' },
    { day: '2026-12-08', grantedFlux: 5, streakDays: 4, claimedAt: '2026-12-08T08:05:00Z' },
  ],
}

const unclaimedTodayData: DailyCheckInCalendarData = {
  ...claimedTodayData,
  claimedToday: false,
  currentStreak: 3,
  days: claimedTodayData.days.slice(0, -1),
}

const emptyMonthData: DailyCheckInCalendarData = {
  ...claimedTodayData,
  month: '2026-11',
  days: [],
}
</script>

<template>
  <Story
    title="Daily Check-In Board"
    group="flux"
    :layout="{ type: 'grid', width: 400 }"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant id="ready-claimed" title="Ready (Claimed Today)">
      <DailyCheckInBoard
        :calendar="claimedTodayData"
        month="2026-12"
        :notice-muted="noticeMuted"
        @update:notice-muted="noticeMuted = $event"
      />
    </Variant>

    <Variant id="ready-unclaimed" title="Ready (Unclaimed Today)">
      <DailyCheckInBoard
        :calendar="unclaimedTodayData"
        month="2026-12"
      />
    </Variant>

    <Variant id="empty-month" title="Empty Month">
      <DailyCheckInBoard
        :calendar="emptyMonthData"
        month="2026-11"
      />
    </Variant>

    <Variant id="loading" title="Loading Skeleton">
      <DailyCheckInBoard
        :calendar="null"
        month="2026-12"
        :loading="true"
      />
    </Variant>

    <Variant id="error" title="Error">
      <DailyCheckInBoard
        :calendar="null"
        month="2026-12"
        error="Failed to load check-in history. Try again."
      />
    </Variant>
  </Story>
</template>
