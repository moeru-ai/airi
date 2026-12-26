import { ContextUpdateStrategy } from '@proj-airi/server-sdk'
import { addDays } from 'date-fns'
import { millisecondsInDay } from 'date-fns/constants'
import { describe, expect, it } from 'vitest'

import { Emotion } from '../../../constants/emotions'
import { applyEmotion, createAffect } from '../../../libs/affect'
import { AFFECT_CONTEXT_ID, createAffectContext, withAffectContext } from './affect'

const DAY_ONE = new Date(2026, 0, 10, 12, 0, 0).getTime()

describe('createAffectContext', () => {
  it('returns undefined before the first interaction', () => {
    expect(createAffectContext(undefined, DAY_ONE)).toBeUndefined()
    expect(createAffectContext(createAffect('airi', DAY_ONE), DAY_ONE)).toBeUndefined()
  })

  it('includes the elapsed time, last mood and relationship level in user-role context', () => {
    const state = applyEmotion(
      createAffect('airi', DAY_ONE),
      { name: Emotion.Happy, intensity: 1 },
      DAY_ONE,
    )
    const context = createAffectContext(state, DAY_ONE + 2 * millisecondsInDay)

    expect(context).toMatchObject({
      contextId: 'system:affect',
      strategy: ContextUpdateStrategy.ReplaceSelf,
      metadata: { source: { id: 'system:affect' } },
    })
    expect(context?.text).toContain('Time since last interaction: 2 days.')
    expect(context?.text).toContain('Current mood:')
    expect(context?.text).toContain('happy')
    expect(context?.text).toContain('Relationship level: stranger.')
    expect(context?.text).toContain('Consecutive days with interaction: 1.')
  })

  it('replaces the affect bucket of a request snapshot and removes it without observations', () => {
    const state = applyEmotion(
      createAffect('airi', DAY_ONE),
      { name: Emotion.Happy, intensity: 1 },
      DAY_ONE,
    )
    const stale = createAffectContext(state, DAY_ONE)
    const snapshot = stale ? { [AFFECT_CONTEXT_ID]: [stale] } : {}

    expect(withAffectContext(snapshot, undefined, DAY_ONE)).toEqual({})
    const next = withAffectContext(snapshot, state, DAY_ONE)
    expect(Object.keys(next)).toEqual([AFFECT_CONTEXT_ID])
    expect(next[AFFECT_CONTEXT_ID]?.[0]?.text).toContain('Current mood: happy')
  })

  it('shows the decayed mood after time away', () => {
    let state = applyEmotion(
      createAffect('airi', DAY_ONE),
      { name: Emotion.Angry, intensity: 1 },
      DAY_ONE,
    )
    state = applyEmotion(state, { name: Emotion.Angry, intensity: 1 }, addDays(DAY_ONE, 1).getTime())
    const fresh = createAffectContext(state, addDays(DAY_ONE, 1).getTime())
    const later = createAffectContext(state, addDays(DAY_ONE, 1).getTime() + 6 * millisecondsInDay)

    expect(fresh?.text).toContain('angry 70%')
    expect(later?.text).toContain('Time since last interaction: 6 days.')
    expect(later?.text).toContain('neutral 83%')
    expect(later?.text).toContain('angry 17%')
  })
})
