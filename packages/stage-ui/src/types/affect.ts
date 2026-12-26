import type { Emotion } from '../constants/emotions'

/** The weight of each emotion in the current mood. The weights sum to 1. */
export type MoodVector = Record<Emotion, number>

/** One moment that the character keeps about its relationship with the user. */
export interface AffectMilestone {
  at: number
  text: string
}

/** Consecutive local days with at least one interaction. */
export interface AffectStreak {
  current: number
  /** Local calendar day of the last interaction, as `yyyy-MM-dd`. Empty before the first interaction. */
  lastDay: string
}

export type RelationshipLevel = 'stranger' | 'acquaintance' | 'friendly' | 'close' | 'bonded'

/**
 * Emotional state of one character card. It uses the ownership shape of `MemoryEntry`: `persona` is the card id and
 * `updatedAt` is the last change, so a synced character memory model can adopt this record later.
 */
export interface CharacterAffect {
  /** Version of this stored shape. */
  version: 1
  /** The character card that owns this state. */
  persona: string
  mood: MoodVector
  lastInteractionAt: number
  streak: AffectStreak
  milestones: AffectMilestone[]
  interactionCount: number
  /** Running mean of message-level sentiment, from -1 to 1. */
  sentiment: number
  updatedAt: number
}
