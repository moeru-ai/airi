import type { AnalyticsSurface } from './surface'

import { rawLocalStorage } from '@proj-airi/stage-shared/storage'

/** Minimum awake companion duration reported, filtering out instant bounces and reloads. */
export const COMPANION_SESSION_MIN_DURATION_SEC = 10

/** Local tick interval for accumulating awake duration without emitting network traffic. */
export const COMPANION_SESSION_TICK_MS = 60_000

/**
 * Maximum wall-clock jump credited to a single tick.
 * Gaps longer than this indicate OS sleep or hibernation and are excluded from companion time.
 */
export const COMPANION_SESSION_MAX_TICK_DELTA_MS = 90_000

export const COMPANION_SESSION_STORAGE_KEY = 'airi:analytics:companion-session'

export interface CompanionSessionSnapshot {
  platform: AnalyticsSurface
  startedAt: number
  durationMs: number
  updatedAt: number
}

export interface CompanionSessionFlushPayload {
  platform: AnalyticsSurface
  duration_sec: number
  end_reason: 'unload' | 'recovered'
}

export interface CompanionSessionTrackerOptions {
  platform: AnalyticsSurface
  emit: (payload: CompanionSessionFlushPayload, options?: { beforeNavigation?: boolean }) => void
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null
  now?: () => number
  tickMs?: number
  maxTickDeltaMs?: number
  minDurationSec?: number
}

export interface CompanionSessionTracker {
  /** Stops ticking and clears any persisted snapshot (used when the user opts out of analytics). */
  stop: (options?: { clearSnapshot?: boolean }) => void
  /** Flushes the active session once as an unload event if it meets the minimum duration threshold. */
  flushUnload: () => void
  /** Advances the accumulator and persists the latest snapshot (exposed for deterministic testing). */
  tick: () => void
}

function readSnapshot(storage: Pick<Storage, 'getItem'> | null | undefined): CompanionSessionSnapshot | null {
  if (!storage)
    return null
  try {
    const raw = storage.getItem(COMPANION_SESSION_STORAGE_KEY)
    if (!raw)
      return null
    const parsed = JSON.parse(raw) as Partial<CompanionSessionSnapshot>
    if (
      typeof parsed.platform !== 'string'
      || typeof parsed.startedAt !== 'number'
      || !Number.isFinite(parsed.startedAt)
      || typeof parsed.durationMs !== 'number'
      || !Number.isFinite(parsed.durationMs)
      || parsed.durationMs < 0
      || typeof parsed.updatedAt !== 'number'
      || !Number.isFinite(parsed.updatedAt)
    ) {
      return null
    }
    return parsed as CompanionSessionSnapshot
  }
  catch {
    return null
  }
}

function writeSnapshot(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  snapshot: CompanionSessionSnapshot,
): void {
  if (!storage)
    return
  try {
    storage.setItem(COMPANION_SESSION_STORAGE_KEY, JSON.stringify(snapshot))
  }
  catch {
    // Ignore quota or private-browsing storage errors.
  }
}

function removeSnapshot(storage: Pick<Storage, 'removeItem'> | null | undefined): void {
  if (!storage)
    return
  try {
    storage.removeItem(COMPANION_SESSION_STORAGE_KEY)
  }
  catch {
    // Ignore storage errors.
  }
}

/**
 * Tracks awake companion duration for the lifecycle-owning window with zero periodic network traffic.
 *
 * Accumulates elapsed time in memory on a local interval, discarding large wall-clock jumps caused by
 * OS sleep/hibernation, persists a crash-recovery snapshot locally, and emits one `companion_session_ended`
 * event on clean unload or on next startup if the previous process exited abruptly.
 */
export function startCompanionSessionTracker(options: CompanionSessionTrackerOptions): CompanionSessionTracker {
  const now = options.now ?? (() => Date.now())
  const tickMs = options.tickMs ?? COMPANION_SESSION_TICK_MS
  const maxTickDeltaMs = options.maxTickDeltaMs ?? COMPANION_SESSION_MAX_TICK_DELTA_MS
  const minDurationSec = options.minDurationSec ?? COMPANION_SESSION_MIN_DURATION_SEC
  const storage = options.storage !== undefined
    ? options.storage
    : (rawLocalStorage() ?? null)
  const target = options.target !== undefined
    ? options.target
    : (typeof window !== 'undefined' ? window : null)

  // Flush any un-sent session left behind by an abrupt exit, OS shutdown, or tray force-quit.
  const previous = readSnapshot(storage)
  if (previous) {
    removeSnapshot(storage)
    const recoveredSec = Math.round(previous.durationMs / 1000)
    if (recoveredSec >= minDurationSec) {
      options.emit({
        platform: previous.platform,
        duration_sec: recoveredSec,
        end_reason: 'recovered',
      })
    }
  }

  const startedAt = now()
  let lastTickAt = startedAt
  let durationMs = 0
  let active = true
  let flushed = false

  function accumulate(): void {
    const current = now()
    const delta = current - lastTickAt
    lastTickAt = current
    if (delta > 0 && delta <= maxTickDeltaMs)
      durationMs += delta
  }

  function tick(): void {
    if (!active || flushed)
      return
    accumulate()
    writeSnapshot(storage, {
      platform: options.platform,
      startedAt,
      durationMs,
      updatedAt: lastTickAt,
    })
  }

  function flushUnload(): void {
    if (!active || flushed)
      return
    flushed = true
    accumulate()
    removeSnapshot(storage)
    const durationSec = Math.round(durationMs / 1000)
    if (durationSec >= minDurationSec) {
      options.emit({
        platform: options.platform,
        duration_sec: durationSec,
        end_reason: 'unload',
      }, { beforeNavigation: true })
    }
  }

  const timer = setInterval(tick, tickMs)
  target?.addEventListener('pagehide', flushUnload)
  target?.addEventListener('beforeunload', flushUnload)

  function stop(stopOptions?: { clearSnapshot?: boolean }): void {
    if (!active)
      return
    active = false
    clearInterval(timer)
    target?.removeEventListener('pagehide', flushUnload)
    target?.removeEventListener('beforeunload', flushUnload)
    if (stopOptions?.clearSnapshot)
      removeSnapshot(storage)
  }

  return {
    stop,
    flushUnload,
    tick,
  }
}
