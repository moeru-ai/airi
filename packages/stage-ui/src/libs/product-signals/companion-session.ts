import type { AnalyticsSurface } from './surface'

import { rawLocalStorage } from '@proj-airi/stage-shared/storage'

/** Minimum awake companion duration reported, filtering out instant bounces and reloads. */
export const COMPANION_SESSION_MIN_DURATION_SEC = 10

/** Local tick interval for accumulating awake duration without emitting network traffic. */
export const COMPANION_SESSION_TICK_MS = 60_000

/**
 * Maximum wall-clock jump credited to a single tick.
 * Gaps longer than this indicate OS sleep/hibernation (excluded from companion time) or a stale tab snapshot.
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
  createSessionId?: () => string
  tickMs?: number
  maxTickDeltaMs?: number
  minDurationSec?: number
}

export interface CompanionSessionTracker {
  /** Stops ticking and clears this session's persisted snapshot (used when the user opts out of analytics). */
  stop: (options?: { clearSnapshot?: boolean }) => void
  /** Idempotently flushes the current segment once on `pagehide` / `beforeunload`. */
  flushUnload: () => void
  /** Advances the accumulator, recovers stale snapshots, and persists this session's snapshot. */
  tick: () => void
}

function isValidSnapshot(value: unknown): value is CompanionSessionSnapshot {
  if (!value || typeof value !== 'object')
    return false
  const parsed = value as Partial<CompanionSessionSnapshot>
  return typeof parsed.platform === 'string'
    && typeof parsed.startedAt === 'number'
    && Number.isFinite(parsed.startedAt)
    && typeof parsed.durationMs === 'number'
    && Number.isFinite(parsed.durationMs)
    && parsed.durationMs >= 0
    && typeof parsed.updatedAt === 'number'
    && Number.isFinite(parsed.updatedAt)
}

function readSnapshots(storage: Pick<Storage, 'getItem'> | null | undefined): Record<string, CompanionSessionSnapshot> {
  if (!storage)
    return {}
  try {
    const raw = storage.getItem(COMPANION_SESSION_STORAGE_KEY)
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    // Support legacy single-snapshot layout if one exists from an earlier build.
    if (isValidSnapshot(parsed))
      return { legacy: parsed }
    const entries: Record<string, CompanionSessionSnapshot> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (isValidSnapshot(value))
        entries[key] = value
    }
    return entries
  }
  catch {
    return {}
  }
}

function writeSnapshots(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined,
  snapshots: Record<string, CompanionSessionSnapshot>,
): void {
  if (!storage)
    return
  try {
    if (Object.keys(snapshots).length === 0)
      storage.removeItem(COMPANION_SESSION_STORAGE_KEY)
    else
      storage.setItem(COMPANION_SESSION_STORAGE_KEY, JSON.stringify(snapshots))
  }
  catch {
    // Ignore quota or private-browsing storage errors.
  }
}

function defaultSessionId(now: () => number): string {
  if (typeof globalThis.crypto?.randomUUID === 'function')
    return globalThis.crypto.randomUUID()
  return `${now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Tracks awake companion duration for the lifecycle-owning window with zero periodic network traffic.
 *
 * Each runtime owns its own snapshot entry so concurrent web tabs never overwrite or recover each other.
 * Large wall-clock jumps (> `maxTickDeltaMs`) indicate OS sleep/hibernation and are excluded; stale
 * snapshots left behind by abrupt exits are recovered once their heartbeat ages past `maxTickDeltaMs`.
 */
export function startCompanionSessionTracker(options: CompanionSessionTrackerOptions): CompanionSessionTracker {
  const now = options.now ?? (() => Date.now())
  const createSessionId = options.createSessionId ?? (() => defaultSessionId(now))
  const tickMs = options.tickMs ?? COMPANION_SESSION_TICK_MS
  const maxTickDeltaMs = options.maxTickDeltaMs ?? COMPANION_SESSION_MAX_TICK_DELTA_MS
  const minDurationSec = options.minDurationSec ?? COMPANION_SESSION_MIN_DURATION_SEC
  const storage = options.storage !== undefined
    ? options.storage
    : (rawLocalStorage() ?? null)
  const target = options.target !== undefined
    ? options.target
    : (typeof window !== 'undefined' ? window : null)

  let sessionId = createSessionId()
  let startedAt = now()
  let lastTickAt = startedAt
  let durationMs = 0
  let active = true
  let flushed = false

  function recoverStaleSnapshots(current: number): Record<string, CompanionSessionSnapshot> {
    const snapshots = readSnapshots(storage)
    let changed = false
    for (const [id, snapshot] of Object.entries(snapshots)) {
      if (id === sessionId)
        continue
      if (current - snapshot.updatedAt <= maxTickDeltaMs)
        continue
      delete snapshots[id]
      changed = true
      const recoveredSec = Math.round(snapshot.durationMs / 1000)
      if (recoveredSec >= minDurationSec) {
        options.emit({
          platform: snapshot.platform,
          duration_sec: recoveredSec,
          end_reason: 'recovered',
        })
      }
    }
    if (changed)
      writeSnapshots(storage, snapshots)
    return snapshots
  }

  function removeOwnSnapshot(): void {
    const snapshots = readSnapshots(storage)
    if (!(sessionId in snapshots))
      return
    delete snapshots[sessionId]
    writeSnapshots(storage, snapshots)
  }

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
    const snapshots = recoverStaleSnapshots(lastTickAt)
    snapshots[sessionId] = {
      platform: options.platform,
      startedAt,
      durationMs,
      updatedAt: lastTickAt,
    }
    writeSnapshots(storage, snapshots)
  }

  function flushUnload(): void {
    if (!active || flushed)
      return
    flushed = true
    accumulate()
    removeOwnSnapshot()
    const durationSec = Math.round(durationMs / 1000)
    if (durationSec >= minDurationSec) {
      options.emit({
        platform: options.platform,
        duration_sec: durationSec,
        end_reason: 'unload',
      }, { beforeNavigation: true })
    }
  }

  function handlePageShow(event: Event): void {
    if (!active || !flushed)
      return
    if (!('persisted' in event) || !(event as PageTransitionEvent).persisted)
      return
    sessionId = createSessionId()
    startedAt = now()
    lastTickAt = startedAt
    durationMs = 0
    flushed = false
  }

  // Recover any stale sessions from prior abrupt exits without touching actively ticking sibling tabs.
  recoverStaleSnapshots(startedAt)

  const timer = setInterval(tick, tickMs)
  target?.addEventListener('pagehide', flushUnload)
  target?.addEventListener('beforeunload', flushUnload)
  target?.addEventListener('pageshow', handlePageShow)

  function stop(stopOptions?: { clearSnapshot?: boolean }): void {
    if (!active)
      return
    active = false
    clearInterval(timer)
    target?.removeEventListener('pagehide', flushUnload)
    target?.removeEventListener('beforeunload', flushUnload)
    target?.removeEventListener('pageshow', handlePageShow)
    if (stopOptions?.clearSnapshot)
      removeOwnSnapshot()
  }

  return {
    stop,
    flushUnload,
    tick,
  }
}
