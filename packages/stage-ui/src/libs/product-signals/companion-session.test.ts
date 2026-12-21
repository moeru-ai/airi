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
  const listeners = new Map<string, Set<(event: Event) => void>>()
  return {
    addEventListener(event: string, listener: EventListenerOrEventListenerObject) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener as (event: Event) => void)
      listeners.set(event, set)
    },
    removeEventListener(event: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(event)?.delete(listener as (event: Event) => void)
    },
    dispatch(event: string, payload: Record<string, unknown> = {}) {
      const evt = Object.assign({ type: event }, payload) as unknown as Event
      for (const listener of listeners.get(event) ?? [])
        listener(evt)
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
      createSessionId: () => 'sess-1',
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
      createSessionId: () => 'sess-short',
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
      createSessionId: () => 'sess-sleep',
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

  it('recovers only stale snapshots from crashed sessions without touching active sibling tabs', () => {
    vi.useFakeTimers()
    let clock = 5_000_000
    const storage = createMemoryStorage()
    const target1 = createMockTarget()
    const target2 = createMockTarget()
    const emitted: CompanionSessionFlushPayload[] = []

    // Pre-existing stale crashed desktop session (updated > 90s ago)
    storage.setItem(COMPANION_SESSION_STORAGE_KEY, JSON.stringify({
      crashed: {
        platform: 'desktop',
        startedAt: 1_000_000,
        durationMs: 1_800_000,
        updatedAt: 2_800_000,
      },
    }))

    // Tab 1 starts -> recovers crashed session, begins ticking
    const tab1 = startCompanionSessionTracker({
      platform: 'web',
      storage,
      target: target1,
      now: () => clock,
      createSessionId: () => 'tab-1',
      emit: payload => emitted.push(payload),
    })
    expect(emitted).toEqual([{
      platform: 'desktop',
      duration_sec: 1800,
      end_reason: 'recovered',
    }])

    clock += 60_000
    tab1.tick()

    // Tab 2 opens 20s later while Tab 1 is still actively ticking -> must NOT steal or recover Tab 1
    clock += 20_000
    const tab2 = startCompanionSessionTracker({
      platform: 'web',
      storage,
      target: target2,
      now: () => clock,
      createSessionId: () => 'tab-2',
      emit: payload => emitted.push(payload),
    })
    expect(emitted).toHaveLength(1)

    // Both tabs tick and unload independently without clobbering each other's snapshot
    clock += 40_000
    tab1.tick()
    tab2.tick()

    clock += 15_000
    target1.dispatch('pagehide')
    expect(JSON.parse(storage.getItem(COMPANION_SESSION_STORAGE_KEY)!)).toHaveProperty('tab-2')

    clock += 15_000
    target2.dispatch('pagehide')
    expect(storage.getItem(COMPANION_SESSION_STORAGE_KEY)).toBeNull()
    expect(emitted).toEqual([
      { platform: 'desktop', duration_sec: 1800, end_reason: 'recovered' },
      { platform: 'web', duration_sec: 135, end_reason: 'unload' },
      { platform: 'web', duration_sec: 70, end_reason: 'unload' },
    ])
    tab1.stop()
    tab2.stop()
  })

  it('restarts tracking after back-forward cache restoration on persisted pageshow', () => {
    vi.useFakeTimers()
    let clock = 1_000_000
    const storage = createMemoryStorage()
    const target = createMockTarget()
    const emitted: CompanionSessionFlushPayload[] = []
    let seq = 0

    const tracker = startCompanionSessionTracker({
      platform: 'web',
      storage,
      target,
      now: () => clock,
      createSessionId: () => `bf-${++seq}`,
      emit: payload => emitted.push(payload),
    })

    // First visit: 30s then enters bfcache
    clock += 30_000
    target.dispatch('pagehide', { persisted: true })
    expect(emitted).toEqual([{ platform: 'web', duration_sec: 30, end_reason: 'unload' }])

    // Restored from bfcache 10 minutes later -> starts a fresh segment without counting bfcache idle time
    clock += 600_000
    target.dispatch('pageshow', { persisted: true })
    clock += 60_000
    tracker.tick()
    clock += 20_000
    target.dispatch('pagehide')

    expect(emitted).toEqual([
      { platform: 'web', duration_sec: 30, end_reason: 'unload' },
      { platform: 'web', duration_sec: 80, end_reason: 'unload' },
    ])
    tracker.stop()
  })

  it('stops tracking and clears only its own snapshot on opt-out without emitting', () => {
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
      createSessionId: () => 'opt-out',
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
