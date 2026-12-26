import type { Emotion, EmotionPayload } from '../constants/emotions'
import type { AffectMilestone, CharacterAffect, MoodVector, RelationshipLevel } from '../types/affect'

import { differenceInCalendarDays, format, parseISO } from 'date-fns'
import { millisecondsInDay } from 'date-fns/constants'

import { EMOTION_VALUES, Emotion as EmotionName } from '../constants/emotions'

/** How much one message moves the mood. One fresh message weighs as much as the decay of a few days. */
export const AFFECT_OBSERVATION_WEIGHT = 0.5
/** Time for half of the mood to return to neutral. */
export const AFFECT_MOOD_HALF_LIFE_DAYS = 3
/** Upper bound of stored milestones per character card. */
export const AFFECT_MAX_MILESTONES = 50

const SENTIMENT_BY_EMOTION: Record<Emotion, number> = {
  [EmotionName.Happy]: 1,
  [EmotionName.Curious]: 0.4,
  [EmotionName.Surprise]: 0.2,
  [EmotionName.Think]: 0,
  [EmotionName.Neutral]: 0,
  [EmotionName.Question]: -0.1,
  [EmotionName.Awkward]: -0.3,
  [EmotionName.Sad]: -0.8,
  [EmotionName.Angry]: -1,
}

const RELATIONSHIP_RANK: Record<RelationshipLevel, number> = {
  stranger: 0,
  acquaintance: 1,
  friendly: 2,
  close: 3,
  bonded: 4,
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function weightOf(mood: MoodVector, emotion: Emotion) {
  const value = mood[emotion]
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

/** Mood of a character card before any interaction: neutral. */
export function initialMood(): MoodVector {
  return Object.fromEntries(
    EMOTION_VALUES.map(emotion => [emotion, emotion === EmotionName.Neutral ? 1 : 0]),
  ) as MoodVector
}

/** Makes the weights non-negative and sums them to 1. A vector without weight becomes the neutral mood. */
export function normalizeMood(mood: MoodVector): MoodVector {
  const total = EMOTION_VALUES.reduce((sum, emotion) => sum + weightOf(mood, emotion), 0)
  if (!Number.isFinite(total) || total <= 0)
    return initialMood()
  return Object.fromEntries(
    EMOTION_VALUES.map(emotion => [emotion, weightOf(mood, emotion) / total]),
  ) as MoodVector
}

/**
 * Returns the mood after `elapsedMs` without interaction. Each weight moves toward the neutral prior with
 * exponential decay, so a mood returns halfway to neutral after `AFFECT_MOOD_HALF_LIFE_DAYS`.
 */
export function decayMood(mood: MoodVector, elapsedMs: number): MoodVector {
  const normalized = normalizeMood(mood)
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  if (elapsed === 0)
    return normalized

  const remaining = 0.5 ** (elapsed / (AFFECT_MOOD_HALF_LIFE_DAYS * millisecondsInDay))
  const decayed = Object.fromEntries(
    EMOTION_VALUES.map((emotion) => {
      const prior = emotion === EmotionName.Neutral ? 1 : 0
      return [emotion, prior + remaining * (weightOf(normalized, emotion) - prior)]
    }),
  ) as MoodVector
  return normalizeMood(decayed)
}

/** The mood that one emotion observation pulls toward. Intensity scales how far it moves from neutral. */
export function moodForEmotion(emotion: EmotionPayload): MoodVector {
  const intensity = clamp(Number.isFinite(emotion.intensity) ? emotion.intensity : 1, 0, 1)
  const target = Object.fromEntries(
    EMOTION_VALUES.map((name) => {
      const prior = name === EmotionName.Neutral ? 1 : 0
      if (name === emotion.name)
        return [name, prior + intensity * (1 - prior)]
      return [name, prior * (1 - intensity)]
    }),
  ) as MoodVector
  return normalizeMood(target)
}

/** Sentiment of one message in the range -1 to 1, scaled by the emotion intensity. */
export function sentimentOfEmotion(emotion: EmotionPayload): number {
  const intensity = clamp(Number.isFinite(emotion.intensity) ? emotion.intensity : 1, 0, 1)
  return clamp((SENTIMENT_BY_EMOTION[emotion.name] ?? 0) * intensity, -1, 1)
}

/** Empty affinity state of a character card before its first interaction. */
export function createAffect(persona: string, now = Date.now()): CharacterAffect {
  return {
    version: 1,
    persona,
    mood: initialMood(),
    lastInteractionAt: 0,
    streak: { current: 0, lastDay: '' },
    milestones: [],
    interactionCount: 0,
    sentiment: 0,
    updatedAt: now,
  }
}

function dayKeyOf(now: number) {
  return format(now, 'yyyy-MM-dd')
}

/** Advances the streak for an interaction at `now`. A gap of one or more days starts a new streak at 1. */
export function updateStreak(streak: CharacterAffect['streak'], now: number): CharacterAffect['streak'] {
  const day = dayKeyOf(now)
  if (!streak.lastDay || streak.current <= 0)
    return { current: 1, lastDay: day }
  if (streak.lastDay === day)
    return streak

  const days = differenceInCalendarDays(now, parseISO(streak.lastDay))
  if (days === 1)
    return { current: streak.current + 1, lastDay: day }
  // A later day that is not the next day breaks the streak. An earlier day is clock skew, so the streak stays.
  if (days > 1)
    return { current: 1, lastDay: day }
  return streak
}

/**
 * Relationship strength from 0 to 1. Interaction count and session streak grow it, and message sentiment moves it
 * between its negative and positive ends.
 */
export function relationshipScore(input: Pick<CharacterAffect, 'interactionCount' | 'streak' | 'sentiment'>): number {
  const interactions = 1 - Math.exp(-Math.max(0, input.interactionCount) / 30)
  const streak = Math.min(1, Math.max(0, input.streak.current) / 14)
  const sentiment = (clamp(input.sentiment, -1, 1) + 1) / 2
  return clamp(0.4 * interactions + 0.25 * streak + 0.35 * sentiment, 0, 1)
}

/** Relationship level of a character card from its interaction count, streak and sentiment. */
export function relationshipLevelOf(input: Pick<CharacterAffect, 'interactionCount' | 'streak' | 'sentiment'>): RelationshipLevel {
  const score = relationshipScore(input)
  if (score >= 0.87)
    return 'bonded'
  if (score >= 0.72)
    return 'close'
  if (score >= 0.55)
    return 'friendly'
  if (score >= 0.4)
    return 'acquaintance'
  return 'stranger'
}

/**
 * Applies the emotion observations of one reply at `now`.
 *
 * The old mood decays for the time since the last interaction first. Each observation then blends into the mood with
 * `AFFECT_OBSERVATION_WEIGHT`, so new evidence outweighs older evidence. The whole reply counts as one interaction:
 * the streak and sentiment advance once, and the reply adds a milestone when the relationship level rises.
 */
export function applyEmotions(state: CharacterAffect, emotions: EmotionPayload[], now: number): CharacterAffect {
  if (emotions.length === 0)
    return state

  const elapsed = state.lastInteractionAt > 0 ? Math.max(0, now - state.lastInteractionAt) : 0
  let mood = decayMood(state.mood, elapsed)
  let sentimentTotal = 0
  for (const emotion of emotions) {
    const target = moodForEmotion(emotion)
    mood = normalizeMood(Object.fromEntries(
      EMOTION_VALUES.map(name => [
        name,
        mood[name] * (1 - AFFECT_OBSERVATION_WEIGHT) + target[name] * AFFECT_OBSERVATION_WEIGHT,
      ]),
    ) as MoodVector)
    sentimentTotal += sentimentOfEmotion(emotion)
  }

  const interactionCount = state.interactionCount + 1
  const sentiment = clamp(
    (state.sentiment * state.interactionCount + sentimentTotal / emotions.length) / interactionCount,
    -1,
    1,
  )
  const before: CharacterAffect = {
    ...state,
    mood,
    lastInteractionAt: now,
    streak: updateStreak(state.streak, now),
    interactionCount,
    sentiment,
    updatedAt: now,
  }
  const levelBefore = relationshipLevelOf(state)
  const levelAfter = relationshipLevelOf(before)
  if (RELATIONSHIP_RANK[levelAfter] <= RELATIONSHIP_RANK[levelBefore])
    return before

  return appendMilestone(before, `Relationship level reached: ${levelAfter}.`, now, false)
}

/** Applies one emotion observation at `now`. */
export function applyEmotion(state: CharacterAffect, emotion: EmotionPayload, now: number): CharacterAffect {
  return applyEmotions(state, [emotion], now)
}

/** Adds a milestone, removes the oldest ones above `AFFECT_MAX_MILESTONES`, and returns the new state. */
export function appendMilestone(state: CharacterAffect, text: string, now: number, touchUpdatedAt = true): CharacterAffect {
  const trimmed = text.trim()
  if (!trimmed)
    return state
  const milestone: AffectMilestone = { at: now, text: trimmed }
  return {
    ...state,
    milestones: [...state.milestones, milestone].slice(-AFFECT_MAX_MILESTONES),
    updatedAt: touchUpdatedAt ? now : state.updatedAt,
  }
}
