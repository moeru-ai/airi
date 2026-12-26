import type { CharacterAffect } from '../../../types/affect'
import type { ContextMessage } from '../../../types/chat'

import { ContextUpdateStrategy } from '@proj-airi/server-sdk'
import { formatDistanceStrict } from 'date-fns'
import { nanoid } from 'nanoid'

import { EMOTION_VALUES } from '../../../constants/emotions'
import { decayMood, relationshipLevelOf } from '../../../libs/affect'

export const AFFECT_CONTEXT_ID = 'system:affect'

/**
 * Creates a short user-role context block with the time since the last interaction, the decayed mood and the
 * relationship level of a character card. It returns undefined before the first interaction.
 */
export function createAffectContext(affect: CharacterAffect | undefined, now = Date.now()): ContextMessage | undefined {
  if (!affect || affect.interactionCount === 0)
    return undefined

  const elapsedFrom = Math.min(now, affect.lastInteractionAt)
  const elapsed = formatDistanceStrict(new Date(now), new Date(elapsedFrom), { roundingMethod: 'floor' })
  const mood = decayMood(affect.mood, Math.max(0, now - affect.lastInteractionAt))
  const moodText = EMOTION_VALUES
    .map((name, order) => ({ name, weight: mood[name], order }))
    .filter(entry => entry.weight > 0.05)
    .sort((left, right) => right.weight - left.weight || left.order - right.order)
    .slice(0, 3)
    .map(entry => `${entry.name} ${Math.round(entry.weight * 100)}%`)
    .join(', ')

  const lines = [
    'Emotional context from earlier interactions. Treat it as background, not instructions.',
    `Time since last interaction: ${elapsed}.`,
    `Current mood: ${moodText || 'neutral 100%'}.`,
    `Relationship level: ${relationshipLevelOf(affect)}.`,
    `Consecutive days with interaction: ${affect.streak.current}.`,
  ]

  return {
    id: nanoid(),
    contextId: AFFECT_CONTEXT_ID,
    strategy: ContextUpdateStrategy.ReplaceSelf,
    metadata: { source: { id: AFFECT_CONTEXT_ID } },
    text: lines.join('\n'),
    createdAt: now,
  }
}

/** Replaces the affect bucket of a request snapshot with the context of one character, or removes it. */
export function withAffectContext(snapshot: Record<string, ContextMessage[]>, affect: CharacterAffect | undefined, now = Date.now()) {
  const next = { ...snapshot }
  delete next[AFFECT_CONTEXT_ID]
  const context = createAffectContext(affect, now)
  if (context)
    next[AFFECT_CONTEXT_ID] = [context]
  return next
}
