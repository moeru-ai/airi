import type {
  DualPathAutonomyEpisode,
  DualPathEpisodeOutcome,
  DualPathSealedEvalSnapshot,
  DualPathWeeklyAutonomyPoint,
} from '../../../../shared/eventa/dual-path'

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { redactText, redactValue } from '@proj-airi/computer-use-mcp'

export const AUTONOMY_EPISODES_FILENAME = 'autonomy-episodes.jsonl'
export const SEALED_EVAL_HISTORY_FILENAME = 'sealed-eval-history.jsonl'

const VALID_OUTCOMES = new Set<DualPathEpisodeOutcome>([
  'independent_local',
  'sidecar_recovered',
  'delegated_to_a',
  'user_corrected',
  'failed',
])

/** Deterministic UTC ISO-8601 week identifier formatted as `YYYY-Www`. */
export function getIsoWeekId(date: Date = new Date()): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const dayNum = utc.getUTCDay() || 7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil((((utc.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7)
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

export function classifyEpisodeOutcome(input: {
  verified: boolean
  completedCleanly?: boolean
  hadFailure: boolean
  delegationCount: number
  correctionCount: number
  sidecarRecoveryCount: number
}): DualPathEpisodeOutcome {
  const succeeded = input.verified || (Boolean(input.completedCleanly) && !input.hadFailure)
  if (!succeeded && input.hadFailure)
    return 'failed'
  if (input.correctionCount > 0)
    return 'user_corrected'
  if (input.delegationCount > 0)
    return 'delegated_to_a'
  if (input.sidecarRecoveryCount > 0)
    return 'sidecar_recovered'
  if (succeeded)
    return 'independent_local'
  return 'failed'
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

export function computeWeeklyAutonomyCurve(
  episodes: DualPathAutonomyEpisode[],
): DualPathWeeklyAutonomyPoint[] {
  const grouped = new Map<string, DualPathAutonomyEpisode[]>()
  for (const episode of episodes) {
    if (!episode?.weekId)
      continue
    let bucket = grouped.get(episode.weekId)
    if (!bucket) {
      bucket = []
      grouped.set(episode.weekId, bucket)
    }
    bucket.push(episode)
  }

  const weekIds = [...grouped.keys()].sort((a, b) => a.localeCompare(b))
  return weekIds.map((weekId) => {
    const bucket = grouped.get(weekId)!
    const total = bucket.length
    let independentLocalCount = 0
    let sidecarRecoveredCount = 0
    let delegatedToACount = 0
    let userCorrectedCount = 0
    let failedCount = 0
    let personaVectorCount = 0
    const adapterSet = new Set<string>()

    for (const ep of bucket) {
      switch (ep.outcome) {
        case 'independent_local':
          independentLocalCount += 1
          break
        case 'sidecar_recovered':
          sidecarRecoveredCount += 1
          break
        case 'delegated_to_a':
          delegatedToACount += 1
          break
        case 'user_corrected':
          userCorrectedCount += 1
          break
        case 'failed':
          failedCount += 1
          break
      }
      if (ep.personaVectorActive)
        personaVectorCount += 1
      if (ep.adapterId?.trim())
        adapterSet.add(ep.adapterId.trim())
    }

    const endToEndSuccessCount = independentLocalCount + sidecarRecoveredCount + delegatedToACount
    return {
      weekId,
      totalEpisodes: total,
      independentLocalCount,
      sidecarRecoveredCount,
      delegatedToACount,
      userCorrectedCount,
      failedCount,
      independentAutonomyRate: total > 0 ? round4(independentLocalCount / total) : 0,
      endToEndSuccessRate: total > 0 ? round4(endToEndSuccessCount / total) : 0,
      delegationRate: total > 0 ? round4(delegatedToACount / total) : 0,
      userCorrectionRate: total > 0 ? round4(userCorrectedCount / total) : 0,
      personaVectorRate: total > 0 ? round4(personaVectorCount / total) : 0,
      activeAdapters: [...adapterSet].sort((a, b) => a.localeCompare(b)),
    }
  })
}

function sanitizeEpisode(raw: DualPathAutonomyEpisode): DualPathAutonomyEpisode {
  const redactedRaw = redactValue(raw).value as DualPathAutonomyEpisode
  const toolsUsed = Array.isArray(redactedRaw.toolsUsed)
    ? [...new Set(redactedRaw.toolsUsed.map(item => redactText(String(item)).value.trim()).filter(Boolean))]
    : []
  return {
    episodeId: redactText(String(redactedRaw.episodeId || '')).value,
    weekId: typeof redactedRaw.weekId === 'string' && redactedRaw.weekId.trim()
      ? redactedRaw.weekId.trim()
      : getIsoWeekId(),
    recordedAt: typeof redactedRaw.recordedAt === 'string' && redactedRaw.recordedAt.trim()
      ? redactedRaw.recordedAt.trim()
      : new Date().toISOString(),
    sessionId: redactText(String(redactedRaw.sessionId || '')).value,
    ...(redactedRaw.taskId ? { taskId: redactText(String(redactedRaw.taskId)).value } : {}),
    outcome: VALID_OUTCOMES.has(redactedRaw.outcome) ? redactedRaw.outcome : 'failed',
    modelId: redactText(String(redactedRaw.modelId || 'unknown')).value,
    backend: redactedRaw.backend,
    adapterId: redactText(String(redactedRaw.adapterId || 'base')).value,
    personaVectorActive: Boolean(redactedRaw.personaVectorActive),
    ...(typeof redactedRaw.personaVectorScale === 'number' && Number.isFinite(redactedRaw.personaVectorScale)
      ? { personaVectorScale: redactedRaw.personaVectorScale }
      : {}),
    toolCallCount: Math.max(0, Math.floor(Number(redactedRaw.toolCallCount) || 0)),
    delegationCount: Math.max(0, Math.floor(Number(redactedRaw.delegationCount) || 0)),
    correctionCount: Math.max(0, Math.floor(Number(redactedRaw.correctionCount) || 0)),
    verified: Boolean(redactedRaw.verified),
    toolsUsed,
  }
}

export class AutonomyTelemetryStore {
  readonly filePath: string
  private readonly episodes: DualPathAutonomyEpisode[] = []
  private readonly indexById = new Map<string, number>()

  constructor(storeRoot: string) {
    this.filePath = join(storeRoot, AUTONOMY_EPISODES_FILENAME)
    this.load()
  }

  private load() {
    if (!existsSync(this.filePath))
      return
    const raw = readFileSync(this.filePath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed)
        continue
      try {
        const parsed = JSON.parse(trimmed) as DualPathAutonomyEpisode
        if (!parsed || typeof parsed.episodeId !== 'string' || !parsed.episodeId.trim())
          continue
        const sanitized = sanitizeEpisode(parsed)
        const existingIdx = this.indexById.get(sanitized.episodeId)
        if (existingIdx !== undefined) {
          this.episodes[existingIdx] = sanitized
        }
        else {
          this.indexById.set(sanitized.episodeId, this.episodes.length)
          this.episodes.push(sanitized)
        }
      }
      catch {
        // Ignore malformed trailing lines during recovery.
      }
    }
  }

  record(episode: DualPathAutonomyEpisode): DualPathAutonomyEpisode {
    const sanitized = sanitizeEpisode(episode)
    const existingIdx = this.indexById.get(sanitized.episodeId)
    if (existingIdx !== undefined) {
      this.episodes[existingIdx] = sanitized
    }
    else {
      this.indexById.set(sanitized.episodeId, this.episodes.length)
      this.episodes.push(sanitized)
    }

    mkdirSync(dirname(this.filePath), { recursive: true })
    appendFileSync(this.filePath, `${JSON.stringify(sanitized)}\n`, 'utf8')
    return sanitized
  }

  getAllEpisodes(): DualPathAutonomyEpisode[] {
    return this.episodes.map(ep => ({ ...ep, toolsUsed: [...ep.toolsUsed] }))
  }

  getWeeklyCurve(): DualPathWeeklyAutonomyPoint[] {
    return computeWeeklyAutonomyCurve(this.episodes)
  }
}

function clampRate(val: unknown): number {
  const n = Number(val)
  if (!Number.isFinite(n))
    return 0
  return Math.max(0, Math.min(1, round4(n)))
}

/** Dual-track static holdout evaluation history preventing task-difficulty drift on weekly curves. */
export class SealedEvalHistoryStore {
  readonly filePath: string
  private readonly snapshots: DualPathSealedEvalSnapshot[] = []
  private readonly indexById = new Map<string, number>()

  constructor(storeRoot: string) {
    this.filePath = join(storeRoot, SEALED_EVAL_HISTORY_FILENAME)
    this.load()
  }

  private load() {
    if (!existsSync(this.filePath))
      return
    const raw = readFileSync(this.filePath, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed)
        continue
      try {
        const parsed = JSON.parse(trimmed) as DualPathSealedEvalSnapshot
        if (!parsed || typeof parsed.snapshotId !== 'string' || !parsed.snapshotId.trim())
          continue
        const sanitized = this.sanitize(parsed)
        const existingIdx = this.indexById.get(sanitized.snapshotId)
        if (existingIdx !== undefined) {
          this.snapshots[existingIdx] = sanitized
        }
        else {
          this.indexById.set(sanitized.snapshotId, this.snapshots.length)
          this.snapshots.push(sanitized)
        }
      }
      catch {
        // Ignore malformed trailing lines during recovery.
      }
    }
  }

  private sanitize(raw: DualPathSealedEvalSnapshot): DualPathSealedEvalSnapshot {
    return {
      snapshotId: redactText(String(raw.snapshotId)).value,
      recordedAt: typeof raw.recordedAt === 'string' && raw.recordedAt.trim() ? raw.recordedAt.trim() : new Date().toISOString(),
      adapterId: redactText(String(raw.adapterId || 'base')).value,
      modelId: redactText(String(raw.modelId || 'unknown')).value,
      holdoutSha256: redactText(String(raw.holdoutSha256 || '')).value,
      toolAutonomyRate: clampRate(raw.toolAutonomyRate),
      antiSycophancyRate: clampRate(raw.antiSycophancyRate),
      detachedMultiTurnRate: clampRate(raw.detachedMultiTurnRate),
      factLockPassRate: clampRate(raw.factLockPassRate),
      generalRetentionRate: clampRate(raw.generalRetentionRate),
    }
  }

  record(snapshot: DualPathSealedEvalSnapshot): DualPathSealedEvalSnapshot {
    const sanitized = this.sanitize(snapshot)
    const existingIdx = this.indexById.get(sanitized.snapshotId)
    if (existingIdx !== undefined) {
      this.snapshots[existingIdx] = sanitized
    }
    else {
      this.indexById.set(sanitized.snapshotId, this.snapshots.length)
      this.snapshots.push(sanitized)
    }
    mkdirSync(dirname(this.filePath), { recursive: true })
    appendFileSync(this.filePath, `${JSON.stringify(sanitized)}\n`, 'utf8')
    return sanitized
  }

  getHistory(): DualPathSealedEvalSnapshot[] {
    return this.snapshots.map(s => ({ ...s }))
  }
}
