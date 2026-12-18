import { describe, expect, it } from 'vitest'

import { resolveStreakBonusHint } from './daily-check-in-streak-hint'

const base = {
  claimedToday: true,
  rewardFlux: 8,
  streakBonusFlux: 1,
  maxRewardFlux: 30,
  nextRewardFlux: 9,
}

describe('resolveStreakBonusHint', () => {
  it('returns no hint without a calendar', () => {
    expect(resolveStreakBonusHint(undefined)).toBeUndefined()
  })

  it('returns no hint when the streak bonus is disabled', () => {
    expect(resolveStreakBonusHint({ ...base, streakBonusFlux: 0, maxRewardFlux: 0, nextRewardFlux: 5 })).toBeUndefined()
  })

  it('shows the capped rule with tomorrow reward before today is claimed', () => {
    expect(resolveStreakBonusHint({ ...base, claimedToday: false })).toEqual({ key: 'streakBonusRuleCapped', bonus: 1, next: 9, max: 30 })
  })

  it('keeps tomorrow reward when today is below the cap and tomorrow reaches it', () => {
    expect(resolveStreakBonusHint({ ...base, rewardFlux: 29, nextRewardFlux: 30 })).toEqual({ key: 'streakBonusTomorrowCapped', bonus: 1, next: 30, max: 30 })
  })

  it('shows the maxed state once today reward reaches the cap', () => {
    expect(resolveStreakBonusHint({ ...base, rewardFlux: 30, nextRewardFlux: 30 })?.key).toBe('streakBonusMaxed')
  })

  it('does not show the maxed state before today is claimed', () => {
    expect(resolveStreakBonusHint({ ...base, claimedToday: false, rewardFlux: 30, nextRewardFlux: 30 })?.key).toBe('streakBonusRuleCapped')
  })

  it('uses the uncapped copy when the server sends no cap', () => {
    expect(resolveStreakBonusHint({ ...base, maxRewardFlux: 0 })?.key).toBe('streakBonusTomorrow')
    expect(resolveStreakBonusHint({ ...base, maxRewardFlux: 0, claimedToday: false })?.key).toBe('streakBonusRule')
  })

  it('falls back to today reward when the server sends no next reward', () => {
    expect(resolveStreakBonusHint({ ...base, nextRewardFlux: 0 })?.next).toBe(8)
  })
})
