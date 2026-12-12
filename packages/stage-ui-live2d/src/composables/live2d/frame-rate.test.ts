import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import { useLive2DFrameRate } from './frame-rate'

describe('adaptive Live2D frame rate', () => {
  let scope: ReturnType<typeof effectScope>

  beforeEach(() => {
    vi.useFakeTimers()
    scope = effectScope()
  })

  afterEach(() => {
    scope.stop()
    vi.useRealTimers()
  })

  function setup(fps: number) {
    const limit = ref(fps)
    const active = ref(false)
    const rate = scope.run(() => useLive2DFrameRate(limit, active))!
    return { ...rate, active, limit }
  }

  it('slows down in two steps and restarts the idle period on interaction', () => {
    const { limit, maxFps, noteActivity } = setup(60)
    expect(maxFps.value).toBe(60)
    vi.advanceTimersByTime(1500)
    expect(maxFps.value).toBe(30)
    vi.advanceTimersByTime(58_499)
    noteActivity()
    vi.advanceTimersByTime(1)
    expect(maxFps.value).toBe(60)
    vi.advanceTimersByTime(59_999)
    expect(maxFps.value).toBe(15)
    expect(limit.value).toBe(60)
    noteActivity()
    expect(maxFps.value).toBe(60)
  })

  it('holds the ceiling during speech, dragging or motion and gives a full idle period after it', async () => {
    const { active, maxFps } = setup(60)
    vi.advanceTimersByTime(60_000)
    active.value = true
    await nextTick()
    vi.advanceTimersByTime(75_000)
    expect(maxFps.value).toBe(60)
    active.value = false
    await nextTick()
    expect(maxFps.value).toBe(60)
    vi.advanceTimersByTime(1500)
    expect(maxFps.value).toBe(30)
    vi.advanceTimersByTime(58_500)
    expect(maxFps.value).toBe(15)
  })

  it('respects a lower ceiling and lets unlimited bypass both idle caps', async () => {
    const { limit, maxFps, noteActivity } = setup(30)
    expect(maxFps.value).toBe(30)
    vi.advanceTimersByTime(60_000)
    expect(maxFps.value).toBe(15)
    noteActivity()
    expect(maxFps.value).toBe(30)
    limit.value = 0
    await nextTick()
    vi.advanceTimersByTime(90_000)
    expect(maxFps.value).toBe(0)
    limit.value = 60
    await nextTick()
    expect(maxFps.value).toBe(60)
    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})
