import type { TurnAttributionRecord } from './types'

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface ReplayBufferEntry {
  windowId: string
  record: TurnAttributionRecord
  verified: boolean
  revoked?: boolean
}

export interface StratifiedReplayBufferOptions {
  journalPath?: string
  strict?: boolean
}

export interface ExportContinualBatchParams {
  currentWindowId: string
  currentItems: TurnAttributionRecord[]
  replayRatio?: number
  totalBatchSize?: number
  strict?: boolean
}

export interface ContinualBatchExport {
  items: TurnAttributionRecord[]
  replayItems: TurnAttributionRecord[]
  currentItems: TurnAttributionRecord[]
  actualReplayRatio: number
  priorWindowCounts: Record<string, number>
}

export function isVerifiedAttributionRecord(
  record: TurnAttributionRecord,
  strict = true,
): boolean {
  if (record.hostHandling === 'rejected')
    return false
  if (record.receipt)
    return record.receipt.outcome === 'verified'
  if (record.origin === 'clarify_policy_verified' && Boolean(record.reason))
    return true
  if (strict)
    return false
  return true
}

export class StratifiedReplayBuffer {
  private readonly journalPath?: string
  private readonly strict: boolean
  private readonly entries: ReplayBufferEntry[] = []
  private readonly revokedAttempts = new Map<string, string>()

  constructor(options: StratifiedReplayBufferOptions = {}) {
    this.journalPath = options.journalPath
    this.strict = options.strict ?? true
    if (this.journalPath && existsSync(this.journalPath)) {
      const content = readFileSync(this.journalPath, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed)
          continue
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          if (parsed && parsed.recordType === 'revocation' && typeof parsed.attemptId === 'string' && parsed.attemptId.trim()) {
            const attemptId = parsed.attemptId.trim()
            const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'user_correction'
            this.revokedAttempts.set(attemptId, reason)
            continue
          }
          if (parsed && typeof parsed.windowId === 'string' && parsed.record) {
            const record = parsed.record as TurnAttributionRecord
            this.entries.push({
              windowId: parsed.windowId,
              record,
              verified: isVerifiedAttributionRecord(record, this.strict),
              revoked: parsed.revoked === true || this.isAttemptRevoked(record.attemptId),
            })
          }
        }
        catch {
          // Ignore malformed trailing journal lines during recovery
        }
      }
      // Apply revocations even if tombstones appeared after entries (normal append order).
      if (this.revokedAttempts.size > 0) {
        for (const entry of this.entries) {
          if (this.isAttemptRevoked(entry.record.attemptId))
            entry.revoked = true
        }
      }
    }
  }

  isAttemptRevoked(attemptId?: string): boolean {
    if (!attemptId)
      return false
    return this.revokedAttempts.has(attemptId)
  }

  revokeAttempt(attemptId: string, reason = 'user_correction'): void {
    const trimmed = attemptId.trim()
    if (!trimmed)
      return
    this.revokedAttempts.set(trimmed, reason)
    for (const entry of this.entries) {
      if (entry.record.attemptId === trimmed)
        entry.revoked = true
    }
    if (this.journalPath) {
      mkdirSync(dirname(this.journalPath), { recursive: true })
      const tombstone = {
        recordType: 'revocation',
        attemptId: trimmed,
        reason,
        recordedAt: new Date().toISOString(),
      }
      appendFileSync(this.journalPath, `${JSON.stringify(tombstone)}\n`, 'utf8')
    }
  }

  record(record: TurnAttributionRecord, windowId = 'default'): ReplayBufferEntry {
    const entry: ReplayBufferEntry = {
      windowId,
      record,
      verified: isVerifiedAttributionRecord(record, this.strict),
      revoked: this.isAttemptRevoked(record.attemptId),
    }
    this.entries.push(entry)

    if (this.journalPath) {
      mkdirSync(dirname(this.journalPath), { recursive: true })
      appendFileSync(this.journalPath, `${JSON.stringify(entry)}\n`, 'utf8')
    }

    return entry
  }

  getAllEntries(options?: { includeRevoked?: boolean }): ReplayBufferEntry[] {
    if (options?.includeRevoked)
      return [...this.entries]
    return this.entries.filter(entry => !entry.revoked && !this.isAttemptRevoked(entry.record.attemptId))
  }

  getWindowRecords(windowId: string): TurnAttributionRecord[] {
    return this.entries
      .filter(entry => entry.windowId === windowId && !entry.revoked && !this.isAttemptRevoked(entry.record.attemptId))
      .map(entry => entry.record)
  }

  exportContinualBatch(params: ExportContinualBatchParams): ContinualBatchExport {
    const replayRatio = params.replayRatio ?? 0.5
    if (typeof replayRatio !== 'number' || Number.isNaN(replayRatio) || replayRatio < 0.5 || replayRatio > 1) {
      throw new RangeError(
        `StratifiedReplayBuffer requires replayRatio >= 0.5 and <= 1.0 to prevent backward drift (got ${replayRatio})`,
      )
    }

    const strict = params.strict ?? true
    const priorByWindow = new Map<string, TurnAttributionRecord[]>()
    let priorPoolSize = 0
    for (const entry of this.entries) {
      if (entry.revoked || this.isAttemptRevoked(entry.record.attemptId))
        continue
      if (entry.windowId === params.currentWindowId || !isVerifiedAttributionRecord(entry.record, strict))
        continue
      let bucket = priorByWindow.get(entry.windowId)
      if (!bucket) {
        bucket = []
        priorByWindow.set(entry.windowId, bucket)
      }
      bucket.push(entry.record)
      priorPoolSize += 1
    }

    let targetReplayCount: number
    let targetCurrentCount: number

    if (params.totalBatchSize !== undefined) {
      const requestedTotal = Math.max(0, Math.floor(params.totalBatchSize))
      targetReplayCount = Math.min(priorPoolSize, Math.ceil(requestedTotal * replayRatio))
      targetCurrentCount = Math.min(
        params.currentItems.length,
        Math.max(0, requestedTotal - targetReplayCount),
      )
      if (targetReplayCount + targetCurrentCount > 0 && replayRatio < 1) {
        const maxCurrentAllowed = Math.floor((targetReplayCount * (1 - replayRatio)) / replayRatio)
        targetCurrentCount = Math.min(targetCurrentCount, maxCurrentAllowed)
      }
      else if (replayRatio >= 1) {
        targetCurrentCount = 0
      }
    }
    else if (replayRatio >= 1) {
      targetReplayCount = priorPoolSize
      targetCurrentCount = 0
    }
    else {
      const neededReplay = Math.ceil((replayRatio / (1 - replayRatio)) * params.currentItems.length)
      if (priorPoolSize >= neededReplay) {
        targetReplayCount = neededReplay
        targetCurrentCount = params.currentItems.length
      }
      else {
        targetReplayCount = priorPoolSize
        targetCurrentCount = Math.floor((targetReplayCount * (1 - replayRatio)) / replayRatio)
      }
    }

    // Stratified round-robin selection across prior verified windows
    const windowIds = Array.from(priorByWindow.keys())
    const cursors = new Map<string, number>(windowIds.map(id => [id, 0]))
    const priorWindowCounts: Record<string, number> = {}
    const replayItems: TurnAttributionRecord[] = []

    while (replayItems.length < targetReplayCount && windowIds.length > 0) {
      let pickedInPass = false
      for (const windowId of windowIds) {
        if (replayItems.length >= targetReplayCount)
          break
        const bucket = priorByWindow.get(windowId)!
        const cursor = cursors.get(windowId)!
        if (cursor < bucket.length) {
          replayItems.push(bucket[cursor])
          cursors.set(windowId, cursor + 1)
          priorWindowCounts[windowId] = (priorWindowCounts[windowId] ?? 0) + 1
          pickedInPass = true
        }
      }
      if (!pickedInPass)
        break
    }

    const selectedCurrent = params.currentItems.slice(0, targetCurrentCount)
    const items = [...replayItems, ...selectedCurrent]
    const actualReplayRatio = items.length > 0 ? replayItems.length / items.length : 0

    return {
      items,
      replayItems,
      currentItems: selectedCurrent,
      actualReplayRatio,
      priorWindowCounts,
    }
  }
}
