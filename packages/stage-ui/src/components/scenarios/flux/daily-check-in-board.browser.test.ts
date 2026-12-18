import type { DailyCheckInCalendarData } from '../../../stores/checkin'

import en from '@proj-airi/i18n/locales/en'

import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-vue'
import { createI18n } from 'vue-i18n'

import DailyCheckInBoard from './daily-check-in-board.vue'

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })

function makeCalendar(overrides: Partial<DailyCheckInCalendarData> = {}): DailyCheckInCalendarData {
  return {
    enabled: true,
    month: '2026-12',
    today: '2026-12-18',
    claimedToday: true,
    rewardFlux: 8,
    budgetRemaining: true,
    currentStreak: 4,
    longestStreak: 7,
    totalDays: 18,
    totalGrantedFlux: 120,
    lastClaimedDay: '2026-12-18',
    baseRewardFlux: 5,
    streakBonusFlux: 1,
    maxRewardFlux: 30,
    nextRewardFlux: 9,
    days: [],
    ...overrides,
  }
}

describe('daily check-in board streak bonus hint', () => {
  it('hides the hint when streak bonus is disabled', () => {
    const screen = render(DailyCheckInBoard, {
      props: {
        calendar: makeCalendar({ streakBonusFlux: 0, maxRewardFlux: 0, nextRewardFlux: 5 }),
        month: '2026-12',
      },
      global: { plugins: [i18n] },
    })

    expect(screen.container.querySelector('[data-testid="daily-checkin-streak-bonus-hint"]')).toBeNull()
  })

  it('keeps showing tomorrow reward when today is below the cap and tomorrow reaches it', async () => {
    const screen = render(DailyCheckInBoard, {
      props: {
        calendar: makeCalendar({
          claimedToday: true,
          currentStreak: 25,
          rewardFlux: 29,
          nextRewardFlux: 30,
          maxRewardFlux: 30,
        }),
        month: '2026-12',
      },
      global: { plugins: [i18n] },
    })

    const hint = screen.getByTestId('daily-checkin-streak-bonus-hint')
    await expect.element(hint).toHaveTextContent('Tomorrow: +30 Flux (+1/day, up to 30)')
  })

  it('shows the maxed state once today reward has reached the cap', async () => {
    const screen = render(DailyCheckInBoard, {
      props: {
        calendar: makeCalendar({
          claimedToday: true,
          currentStreak: 26,
          rewardFlux: 30,
          nextRewardFlux: 30,
          maxRewardFlux: 30,
        }),
        month: '2026-12',
      },
      global: { plugins: [i18n] },
    })

    const hint = screen.getByTestId('daily-checkin-streak-bonus-hint')
    await expect.element(hint).toHaveTextContent('Max streak bonus reached (30 Flux/day)')
  })

  it('shows the streak rule and tomorrow preview before today is claimed', async () => {
    const screen = render(DailyCheckInBoard, {
      props: {
        calendar: makeCalendar({
          claimedToday: false,
          currentStreak: 3,
          rewardFlux: 8,
          nextRewardFlux: 9,
          maxRewardFlux: 30,
        }),
        month: '2026-12',
      },
      global: { plugins: [i18n] },
    })

    const hint = screen.getByTestId('daily-checkin-streak-bonus-hint')
    await expect.element(hint).toHaveTextContent('Streak bonus: +1 Flux/day (up to 30) · tomorrow +9')
  })
})
