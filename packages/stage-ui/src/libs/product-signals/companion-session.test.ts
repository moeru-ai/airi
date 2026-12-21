import type { CompanionSessionFlushPayload } from './companion-session'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  COMPANION_SESSION_STORAGE_KEY,
  startCompanionSessionTracker,
} from './companion-session'

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
  }
}

function createMockTarget() {
  const listeners = new Map<string, Set<() => void>>()
  return {
    addEventListener(event: string, listener: EventListenerOrEventListenerObject) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener as () => void)
      listeners.set(event, set)
    },
    removeEventListener(event: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(event)?.delete(listener as () => void)
    },
    dispatch(event: string) {
      for (const listener of listeners.get(event) ?? [])
        listener()
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('companion session tracker', () => {
  it('emits one unload event via beforeNavigation when duration reaches the threshold', () => {
    vi.useFakeTimers()
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const target = createMockTarget()
    const emitted: Array<{ payload: CompanionSessionFlushPayload, beforeNavigation?: boolean }> = []

    const tracker = startCompanionSessionTracker({
      platform: 'desktop',
      storage,
      target,
      now: () => clock,
      emit: (payload, opts) => emitted.push({ payload, beforeNavigation: opts?.beforeNavigation }),
    })

    clock += 60_000
    vi.advanceTimersByTime(60_000)
    clock += 45_000
    target.dispatch('pagehide')
    // A second unload event (`beforeunload` after `pagehide`) must not emit twice.
    target.dispatch('beforeunload')

    expect(emitted).toEqual([{
      payload: {
        platform: 'desktop',
        duration_sec: 105,
        end_reason: 'unload',
      },
      beforeNavigation: true,
    }])
    expect(storage.getItem(COMPANION_SESSION_STORAGE_KEY)).toBeNull()
    tracker.stop()
  })

  it('ignores short bounces below the minimum duration threshold', () => {
    vi.useFakeTimers()
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const target = createMockTarget()
    const emitted: CompanionSessionFlushPayload[] = []

    const tracker = startCompanionSessionTracker({
      platform: 'web',
      storage,
      target,
      now: () => clock,
      emit: payload => emitted.push(payload),
    })

    clock += 4_000
    target.dispatch('pagehide')

    expect(emitted).toEqual([])
    tracker.stop()
  })

  it('excludes OS sleep or hibernation clock jumps from companion duration', () => {
    vi.useFakeTimers()
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const target = createMockTarget()
    const emitted: CompanionSessionFlushPayload[] = []

    const tracker = startCompanionSessionTracker({
      platform: 'desktop',
      storage,
      target,
      now: () => clock,
      emit: payload => emitted.push(payload),
    })

    // 2 minutes awake
    clock += 60_000
    tracker.tick()
    clock += 60_000
    tracker.tick()
    // 4-hour laptop sleep jump (> 90s cap) must not be credited
    clock += 4 * 60 * 60 * 1000
    tracker.tick()
    // 30 seconds awake after wake-up
    clock += 30_000
    tracker.flushUnload()

    expect(emitted).toEqual([{
      platform: 'desktop',
      duration_sec: 150,
      end_reason: 'unload',
    }])
    tracker.stop()
  })

  it('recovers an unflushed previous session from storage on next launch', () => {
    vi.useFakeTimers()
    const storage = createMemoryStorage()
    storage.setItem(COMPANION_SESSION_STORAGE_KEY, JSON.stringify({
      platform: 'desktop',
      startedAt: 1000,
      durationMs: 1_800_000,
      updatedAt: 1_801_000,
    }))
    const emitted: CompanionSessionFlushPayload[] = []

    const tracker = startCompanionSessionTracker({
      platform: 'desktop',
      storage,
      target: createMockTarget(),
      now: () => 5_000_000,
      emit: payload => emitted.push(payload),
    })

    expect(emitted).toEqual([{
      platform: 'desktop',
      duration_sec: 1800,
      end_reason: 'recovered',
    }])
    expect(storage.getItem(COMPANION_SESSION_STORAGE_KEY)).toBeNull()
    tracker.stop()
  })

  it('stops tracking and clears storage on opt-out without emitting', () => {
    vi.useFakeTimers()
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const target = createMockTarget()
    const emitted: CompanionSessionFlushPayload[] = []

    const tracker = startCompanionSessionTracker({
      platform: 'desktop',
      storage,
      target,
      now: () => clock,
      emit: payload => emitted.push(payload),
    })

    clock += 60_000
    tracker.tick()
    expect(storage.getItem(COMPANION_SESSION_STORAGE_KEY)).not.toBeNull()

    tracker.stop({ clearSnapshot: true })
    expect(storage.getItem(COMPANION_SESSION_STORAGE_KEY)).toBeNull()

    clock += 60_000
    target.dispatch('pagehide')
    expect(emitted).toEqual([])
  })
})
