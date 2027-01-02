import type { DailyCheckInCalendarData } from '../../../stores/checkin'

export type StreakBonusHintKey
  = | 'streakBonusRule'
    | 'streakBonusRuleCapped'
    | 'streakBonusTomorrow'
    | 'streakBonusTomorrowCapped'
    | 'streakBonusMaxed'

export interface StreakBonusHint {
  /** Key under `settings.pages.flux.checkIn`. */
  key: StreakBonusHintKey
  bonus: number
  next: number
  max: number
}

type StreakBonusInput = Pick<DailyCheckInCalendarData, 'claimedToday' | 'rewardFlux' | 'streakBonusFlux' | 'maxRewardFlux' | 'nextRewardFlux'>

/**
 * Picks the streak bonus hint for the check-in board.
 *
 * Returns `undefined` when the server sends no streak bonus or no next reward. The hint never guesses a reward.
 * The maxed state needs today's claimed reward at the cap. A cap reached only tomorrow still shows tomorrow's reward.
 */
export function resolveStreakBonusHint(calendar: StreakBonusInput | null | undefined): StreakBonusHint | undefined {
  if (!calendar || calendar.streakBonusFlux <= 0 || calendar.nextRewardFlux <= 0)
    return undefined

  const bonus = calendar.streakBonusFlux
  const next = calendar.nextRewardFlux
  const max = calendar.maxRewardFlux

  if (max > 0) {
    if (calendar.claimedToday && calendar.rewardFlux >= max)
      return { key: 'streakBonusMaxed', bonus, next, max }
    if (calendar.claimedToday)
      return { key: 'streakBonusTomorrowCapped', bonus, next, max }
    return { key: 'streakBonusRuleCapped', bonus, next, max }
  }

  if (calendar.claimedToday)
    return { key: 'streakBonusTomorrow', bonus, next, max }
  return { key: 'streakBonusRule', bonus, next, max }
}
