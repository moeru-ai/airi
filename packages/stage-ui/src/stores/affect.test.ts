import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { Emotion } from '../constants/emotions'
import { affectRepo, onAffectChanged } from '../database/repos/affect.repo'
import { useAffectStore } from './affect'

const DAY_ONE = new Date(2026, 0, 10, 12, 0, 0).getTime()

vi.mock('../database/storage', async (importOriginal) => {
  const { createStorage } = await import('unstorage')
  const { default: memoryDriver } = await import('unstorage/drivers/memory')
  return {
    ...await importOriginal<typeof import('../database/storage')>(),
    storage: createStorage({ driver: memoryDriver() }),
  }
})

describe('affect store', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await affectRepo.clear()
  })

  it('keeps one affect record for each character card after a reply with multiple emotions', async () => {
    const affect = useAffectStore()
    await affect.ready()

    await affect.observe('airi', [
      { name: Emotion.Happy, intensity: 1 },
      { name: Emotion.Happy, intensity: 1 },
    ], DAY_ONE)
    await affect.observe('nova', { name: Emotion.Sad, intensity: 1 }, DAY_ONE)

    expect(affect.stateOf('airi')?.interactionCount).toBe(1)
    expect(affect.stateOf('airi')?.sentiment).toBeCloseTo(1)
    expect(affect.stateOf('nova')?.interactionCount).toBe(1)
    expect(affect.stateOf('nova')?.mood[Emotion.Sad]).toBeCloseTo(0.5)
  })

  it('reads the records again after a change event in any window', async () => {
    const affect = useAffectStore()
    await affect.ready()
    const changed = vi.fn()
    const unsubscribe = onAffectChanged(changed)

    await affect.addMilestone('airi', 'First talk.', DAY_ONE)

    expect(changed).toHaveBeenCalled()
    expect(affect.stateOf('airi')?.milestones).toEqual([{ at: DAY_ONE, text: 'First talk.' }])
    unsubscribe()
  })
})
