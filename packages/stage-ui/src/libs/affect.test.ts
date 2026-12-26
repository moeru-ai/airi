import { addDays } from 'date-fns'
import { millisecondsInDay } from 'date-fns/constants'
import { describe, expect, it } from 'vitest'

import { Emotion } from '../constants/emotions'
import {
  AFFECT_MOOD_HALF_LIFE_DAYS,
  AFFECT_OBSERVATION_WEIGHT,
  applyEmotion,
  applyEmotions,
  createAffect,
  decayMood,
  initialMood,
  moodForEmotion,
  relationshipLevelOf,
  relationshipScore,
  sentimentOfEmotion,
  updateStreak,
} from './affect'

const DAY_ONE = new Date(2026, 0, 10, 12, 0, 0).getTime()

function sumMood(mood: ReturnType<typeof initialMood>) {
  return Object.values(mood).reduce((sum, weight) => sum + weight, 0)
}

describe('affect mood decay', () => {
  it('starts neutral with weights that sum to 1', () => {
    const mood = initialMood()

    expect(mood[Emotion.Neutral]).toBe(1)
    expect(mood[Emotion.Happy]).toBe(0)
    expect(sumMood(mood)).toBeCloseTo(1)
  })

  it('returns halfway to neutral after the half life', () => {
    const happy = moodForEmotion({ name: Emotion.Happy, intensity: 1 })
    const decayed = decayMood(happy, AFFECT_MOOD_HALF_LIFE_DAYS * millisecondsInDay)

    expect(decayed[Emotion.Happy]).toBeCloseTo(0.5)
    expect(decayed[Emotion.Neutral]).toBeCloseTo(0.5)
    expect(sumMood(decayed)).toBeCloseTo(1)
  })

  it('keeps a fresh observation stronger than the decay of a few days', () => {
    const happy = moodForEmotion({ name: Emotion.Happy, intensity: 1 })
    const decayedAfterFewDays = decayMood(happy, 3 * millisecondsInDay)
    const fresh = moodForEmotion({ name: Emotion.Sad, intensity: 1 })

    expect(fresh[Emotion.Sad]).toBeCloseTo(1)
    // One fresh message blends with weight 0.5, the same size as the 3 day decay factor.
    expect(decayedAfterFewDays[Emotion.Happy]).toBeCloseTo(AFFECT_OBSERVATION_WEIGHT)
  })

  it('scales the emotion weight by intensity and keeps the sum at 1', () => {
    const mood = moodForEmotion({ name: Emotion.Angry, intensity: 0.25 })

    expect(mood[Emotion.Angry]).toBeCloseTo(0.25)
    expect(mood[Emotion.Neutral]).toBeCloseTo(0.75)
    expect(sumMood(mood)).toBeCloseTo(1)
  })
})

describe('affect streak', () => {
  it('counts consecutive days and restarts after a gap', () => {
    let streak = updateStreak({ current: 0, lastDay: '' }, DAY_ONE)
    expect(streak).toEqual({ current: 1, lastDay: '2026-01-10' })

    streak = updateStreak(streak, addDays(DAY_ONE, 0.5).getTime())
    expect(streak).toEqual({ current: 1, lastDay: '2026-01-10' })

    streak = updateStreak(streak, addDays(DAY_ONE, 1).getTime())
    expect(streak).toEqual({ current: 2, lastDay: '2026-01-11' })

    streak = updateStreak(streak, addDays(DAY_ONE, 2).getTime())
    expect(streak).toEqual({ current: 3, lastDay: '2026-01-12' })

    streak = updateStreak(streak, addDays(DAY_ONE, 5).getTime())
    expect(streak).toEqual({ current: 1, lastDay: '2026-01-15' })
  })
})

describe('affect relationship level', () => {
  it('maps sentiment to a value between -1 and 1', () => {
    expect(sentimentOfEmotion({ name: Emotion.Happy, intensity: 1 })).toBe(1)
    expect(sentimentOfEmotion({ name: Emotion.Angry, intensity: 0.5 })).toBe(-0.5)
    expect(sentimentOfEmotion({ name: Emotion.Neutral, intensity: 1 })).toBe(0)
  })

  it('grows with interactions, streak and positive sentiment', () => {
    const cold = relationshipScore({ interactionCount: 0, streak: { current: 0, lastDay: '' }, sentiment: -1 })
    const warm = relationshipScore({ interactionCount: 100, streak: { current: 14, lastDay: '2026-01-10' }, sentiment: 1 })

    expect(cold).toBe(0)
    expect(warm).toBeGreaterThan(0.8)
    expect(warm).toBeGreaterThan(cold)
  })

  it('gives a higher level to more interactions, a longer streak and better sentiment', () => {
    const lonely = relationshipLevelOf({ interactionCount: 1, streak: { current: 1, lastDay: '2026-01-10' }, sentiment: -0.8 })
    const friendly = relationshipLevelOf({ interactionCount: 40, streak: { current: 7, lastDay: '2026-01-10' }, sentiment: 0.4 })
    const bonded = relationshipLevelOf({ interactionCount: 100, streak: { current: 14, lastDay: '2026-01-10' }, sentiment: 0.8 })

    expect(lonely).toBe('stranger')
    expect(friendly).toBe('friendly')
    expect(bonded).toBe('bonded')
  })

  it('counts multiple observations from one reply as one interaction', () => {
    const state = applyEmotions(createAffect('airi', DAY_ONE), [
      { name: Emotion.Happy, intensity: 1 },
      { name: Emotion.Angry, intensity: 1 },
    ], DAY_ONE)

    expect(state.interactionCount).toBe(1)
    expect(state.streak.current).toBe(1)
    expect(state.sentiment).toBeCloseTo(0)
    expect(sumMood(state.mood)).toBeCloseTo(1)
  })

  it('adds a milestone when an observation raises the relationship level', () => {
    let state = createAffect('airi', DAY_ONE)
    for (let index = 0; index < 10; index++)
      state = applyEmotion(state, { name: Emotion.Happy, intensity: 1 }, addDays(DAY_ONE, index).getTime())

    expect(state.interactionCount).toBe(10)
    expect(state.streak.current).toBe(10)
    expect(state.milestones.length).toBeGreaterThan(0)
    expect(state.milestones.at(-1)?.text).toContain('Relationship level reached')
    expect(sumMood(state.mood)).toBeCloseTo(1)
  })
})
