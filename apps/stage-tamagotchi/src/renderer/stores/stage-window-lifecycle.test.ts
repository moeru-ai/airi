import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { shouldSampleStageTransparency } from '../utils/stage-three-transparency'
import { createDefaultWindowLifecycleState, shouldPauseStageFromLifecycle, useStageWindowLifecycleStore } from './stage-window-lifecycle'

describe('stage window lifecycle helpers', () => {
  it('pauses only for hidden or minimized window lifecycle states', () => {
    expect(shouldPauseStageFromLifecycle({
      ...createDefaultWindowLifecycleState(),
      reason: 'show',
      visible: true,
    })).toBe(false)

    expect(shouldPauseStageFromLifecycle({
      ...createDefaultWindowLifecycleState(),
      reason: 'restore',
      visible: true,
    })).toBe(false)

    expect(shouldPauseStageFromLifecycle({
      ...createDefaultWindowLifecycleState(),
      reason: 'hide',
      visible: false,
    })).toBe(false)

    expect(shouldPauseStageFromLifecycle({
      ...createDefaultWindowLifecycleState(),
      minimized: true,
      reason: 'minimize',
    })).toBe(true)
  })

  it('samples stage transparency for a mounted vrm stage regardless of Auto Hide', () => {
    expect(shouldSampleStageTransparency({
      componentState: 'mounted',
      stageModelRenderer: 'vrm',
      stagePaused: false,
    })).toBe(true)

    expect(shouldSampleStageTransparency({
      componentState: 'loading',
      stageModelRenderer: 'vrm',
      stagePaused: false,
    })).toBe(false)

    expect(shouldSampleStageTransparency({
      componentState: 'mounted',
      stageModelRenderer: 'live2d',
      stagePaused: false,
    })).toBe(false)

    expect(shouldSampleStageTransparency({
      componentState: 'mounted',
      stageModelRenderer: 'vrm',
      stagePaused: true,
    })).toBe(false)
  })

  it('pauses Live2D stage during GPU backpressure and resumes when idle', () => {
    setActivePinia(createPinia())
    const store = useStageWindowLifecycleStore()
    expect(store.stagePaused).toBe(false)
    store.setGpuBackpressurePaused(true)
    expect(store.gpuBackpressurePaused).toBe(true)
    expect(store.stagePaused).toBe(true)
    store.setGpuBackpressurePaused(false)
    expect(store.gpuBackpressurePaused).toBe(false)
    expect(store.stagePaused).toBe(false)
  })
})
