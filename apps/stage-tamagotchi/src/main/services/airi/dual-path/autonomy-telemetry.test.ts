import type { DualPathAutonomyEpisode } from '../../../../shared/eventa/dual-path'

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  AutonomyTelemetryStore,
  classifyEpisodeOutcome,
  computeWeeklyAutonomyCurve,
  getIsoWeekId,
  SealedEvalHistoryStore,
} from './autonomy-telemetry'

function makeEpisode(overrides: Partial<DualPathAutonomyEpisode>): DualPathAutonomyEpisode {
  return {
    episodeId: overrides.episodeId ?? 'ep-1',
    weekId: overrides.weekId ?? '2026-W52',
    recordedAt: overrides.recordedAt ?? '2026-12-22T12:00:00.000Z',
    sessionId: overrides.sessionId ?? 'sess-1',
    outcome: overrides.outcome ?? 'independent_local',
    modelId: overrides.modelId ?? 'qwen2.5-3b-l4-merged',
    backend: overrides.backend ?? 'llama-gguf',
    adapterId: overrides.adapterId ?? 'base',
    personaVectorActive: overrides.personaVectorActive ?? false,
    toolCallCount: overrides.toolCallCount ?? 2,
    delegationCount: overrides.delegationCount ?? 0,
    correctionCount: overrides.correctionCount ?? 0,
    verified: overrides.verified ?? true,
    toolsUsed: overrides.toolsUsed ?? ['computer_observe', 'terminal_exec'],
  }
}

describe('autonomy-telemetry', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'airi-autonomy-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('computes deterministic UTC ISO-8601 week ids across year boundaries', () => {
    expect(getIsoWeekId(new Date('2026-12-30T15:00:00.000Z'))).toBe('2026-W53')
    expect(getIsoWeekId(new Date('2027-01-01T00:00:00.000Z'))).toBe('2026-W53')
    expect(getIsoWeekId(new Date('2027-01-04T00:00:00.000Z'))).toBe('2027-W01')
    expect(getIsoWeekId(new Date('2024-12-30T00:00:00.000Z'))).toBe('2025-W01')
  })

  it('classifies episode outcomes with strict precedence', () => {
    expect(classifyEpisodeOutcome({
      verified: false,
      hadFailure: true,
      delegationCount: 1,
      correctionCount: 1,
      sidecarRecoveryCount: 1,
    })).toBe('failed')
    expect(classifyEpisodeOutcome({
      verified: true,
      hadFailure: true,
      delegationCount: 1,
      correctionCount: 1,
      sidecarRecoveryCount: 1,
    })).toBe('user_corrected')
    expect(classifyEpisodeOutcome({
      verified: true,
      hadFailure: false,
      delegationCount: 1,
      correctionCount: 0,
      sidecarRecoveryCount: 1,
    })).toBe('delegated_to_a')
    expect(classifyEpisodeOutcome({
      verified: true,
      hadFailure: false,
      delegationCount: 0,
      correctionCount: 0,
      sidecarRecoveryCount: 1,
    })).toBe('sidecar_recovered')
    expect(classifyEpisodeOutcome({
      verified: true,
      hadFailure: false,
      delegationCount: 0,
      correctionCount: 0,
      sidecarRecoveryCount: 0,
    })).toBe('independent_local')
    expect(classifyEpisodeOutcome({
      verified: false,
      hadFailure: false,
      delegationCount: 0,
      correctionCount: 0,
      sidecarRecoveryCount: 0,
    })).toBe('failed')
    // Clean read-only task counts as independent_local even when receipt outcome stays unknown.
    expect(classifyEpisodeOutcome({
      verified: false,
      completedCleanly: true,
      hadFailure: false,
      delegationCount: 0,
      correctionCount: 0,
      sidecarRecoveryCount: 0,
    })).toBe('independent_local')
    // Failure overrides completedCleanly.
    expect(classifyEpisodeOutcome({
      verified: false,
      completedCleanly: true,
      hadFailure: true,
      delegationCount: 0,
      correctionCount: 0,
      sidecarRecoveryCount: 0,
    })).toBe('failed')
  })

  it('persists dual-track sealed eval snapshots and tolerates malformed lines', () => {
    const store = new SealedEvalHistoryStore(root)
    store.record({
      snapshotId: 'eval-w0',
      recordedAt: '2026-12-30T10:00:00.000Z',
      adapterId: 'base',
      modelId: 'qwen2.5-3b',
      holdoutSha256: 'abc123',
      toolAutonomyRate: 0.5,
      antiSycophancyRate: 0.625,
      detachedMultiTurnRate: 0.5,
      factLockPassRate: 0.75,
      generalRetentionRate: 0.8333,
    })
    appendFileSync(store.filePath, '{bad json line\n', 'utf8')
    const reloaded = new SealedEvalHistoryStore(root)
    expect(reloaded.getHistory()).toHaveLength(1)
    expect(reloaded.getHistory()[0]).toMatchObject({
      snapshotId: 'eval-w0',
      detachedMultiTurnRate: 0.5,
    })
  })

  it('aggregates sorted weekly autonomy points with exact rates and active adapters', () => {
    const curve = computeWeeklyAutonomyCurve([
      makeEpisode({ episodeId: 'w2-1', weekId: '2026-W53', outcome: 'independent_local', adapterId: 'w1-lora', personaVectorActive: true }),
      makeEpisode({ episodeId: 'w2-2', weekId: '2026-W53', outcome: 'independent_local', adapterId: 'w1-lora', personaVectorActive: true }),
      makeEpisode({ episodeId: 'w2-3', weekId: '2026-W53', outcome: 'sidecar_recovered', adapterId: 'w2-lora', personaVectorActive: false }),
      makeEpisode({ episodeId: 'w2-4', weekId: '2026-W53', outcome: 'user_corrected', adapterId: 'w2-lora', correctionCount: 1 }),
      makeEpisode({ episodeId: 'w1-1', weekId: '2026-W52', outcome: 'delegated_to_a', adapterId: 'base', delegationCount: 1 }),
      makeEpisode({ episodeId: 'w1-2', weekId: '2026-W52', outcome: 'failed', adapterId: 'base', verified: false }),
    ])

    expect(curve).toHaveLength(2)
    expect(curve[0]).toMatchObject({
      weekId: '2026-W52',
      totalEpisodes: 2,
      delegatedToACount: 1,
      failedCount: 1,
      independentAutonomyRate: 0,
      endToEndSuccessRate: 0.5,
      delegationRate: 0.5,
      userCorrectionRate: 0,
      personaVectorRate: 0,
      activeAdapters: ['base'],
    })
    expect(curve[1]).toMatchObject({
      weekId: '2026-W53',
      totalEpisodes: 4,
      independentLocalCount: 2,
      sidecarRecoveredCount: 1,
      userCorrectedCount: 1,
      independentAutonomyRate: 0.5,
      endToEndSuccessRate: 0.75,
      delegationRate: 0,
      userCorrectionRate: 0.25,
      personaVectorRate: 0.5,
      activeAdapters: ['w1-lora', 'w2-lora'],
    })
  })

  it('persists, reloads, deduplicates updates, tolerates malformed lines, and redacts secrets', () => {
    const store = new AutonomyTelemetryStore(root)
    const secret = 'sk-proj-1234567890abcdefghijklmnop'
    store.record(makeEpisode({
      episodeId: 'ep-dup',
      taskId: `task with ${secret}`,
      outcome: 'independent_local',
    }))
    // Later update for same episodeId (e.g. user corrected after initial completion)
    store.record(makeEpisode({
      episodeId: 'ep-dup',
      taskId: `task with ${secret}`,
      outcome: 'user_corrected',
      correctionCount: 1,
    }))

    const rawFile = readFileSync(store.filePath, 'utf8')
    expect(rawFile).not.toContain(secret)
    appendFileSync(store.filePath, '{malformed trailing json\n', 'utf8')

    const reloaded = new AutonomyTelemetryStore(root)
    expect(reloaded.getAllEpisodes()).toHaveLength(1)
    expect(reloaded.getAllEpisodes()[0]).toMatchObject({
      episodeId: 'ep-dup',
      outcome: 'user_corrected',
      correctionCount: 1,
    })
    expect(reloaded.getWeeklyCurve()[0]).toMatchObject({
      totalEpisodes: 1,
      userCorrectedCount: 1,
    })
  })
})
