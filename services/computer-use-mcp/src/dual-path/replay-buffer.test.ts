import type { TurnAttributionRecord } from './types'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { isVerifiedAttributionRecord, StratifiedReplayBuffer } from './replay-buffer'

function makeRecord(overrides: Partial<TurnAttributionRecord> = {}): TurnAttributionRecord {
  return {
    turnSeq: 1,
    inputFingerprint: 'fp-1',
    path: 'open-local',
    firstProposal: {
      path: 'open-local',
      candidateKey: 'X',
      raw: 'X',
      adapterActive: false,
      latencyMs: 5,
    },
    hostHandling: 'pass',
    recordedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  }
}

describe('isVerifiedAttributionRecord (D1 strict gate)', () => {
  it('rejects records missing receipt in strict mode by default', () => {
    const record = makeRecord({ receipt: undefined, origin: 'unobserved' })
    expect(isVerifiedAttributionRecord(record)).toBe(false)
    expect(isVerifiedAttributionRecord(record, true)).toBe(false)
    expect(isVerifiedAttributionRecord(record, false)).toBe(true)
  })

  it('rejects records when hostHandling is rejected even with verified receipt or clarify origin', () => {
    const record = makeRecord({
      hostHandling: 'rejected',
      origin: 'clarify_policy_verified',
      reason: 'missing_target',
      receipt: {
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'ok',
        text: 'ok',
      },
    })
    expect(isVerifiedAttributionRecord(record)).toBe(false)
    expect(isVerifiedAttributionRecord(record, false)).toBe(false)
  })

  it('accepts records with verified receipt', () => {
    const record = makeRecord({
      origin: 'verified_exec',
      receipt: {
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'readback_ok',
        text: 'verified',
      },
    })
    expect(isVerifiedAttributionRecord(record)).toBe(true)
  })

  it('accepts clarify_policy_verified only when reason is non-empty', () => {
    expect(isVerifiedAttributionRecord(makeRecord({
      origin: 'clarify_policy_verified',
      reason: 'ambiguous_target_requires_slot_clarification',
      receipt: undefined,
    }))).toBe(true)

    expect(isVerifiedAttributionRecord(makeRecord({
      origin: 'clarify_policy_verified',
      reason: '',
      receipt: undefined,
    }))).toBe(false)

    expect(isVerifiedAttributionRecord(makeRecord({
      origin: 'clarify_policy_verified',
      receipt: undefined,
    }))).toBe(false)
  })

  it('excludes unverified missing-receipt records from exportContinualBatch strictly by default', () => {
    const buffer = new StratifiedReplayBuffer({ strict: false })

    // Missing receipt (should still be excluded by default strict export)
    buffer.record(makeRecord({ turnSeq: 1, inputFingerprint: 'fp-no-receipt' }), 'W1')
    // Verified receipt (included)
    buffer.record(makeRecord({
      turnSeq: 2,
      inputFingerprint: 'fp-verified',
      receipt: {
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'ok',
        text: 'ok',
      },
    }), 'W1')
    // Clarify policy verified with reason (included)
    buffer.record(makeRecord({
      turnSeq: 3,
      inputFingerprint: 'fp-clarify',
      origin: 'clarify_policy_verified',
      reason: 'missing_destination',
    }), 'W1')

    const exported = buffer.exportContinualBatch({
      currentWindowId: 'W2',
      currentItems: [makeRecord({ turnSeq: 10, inputFingerprint: 'fp-cur-1' })],
      replayRatio: 0.5,
    })

    expect(exported.replayItems.map(item => item.inputFingerprint)).toEqual(['fp-verified'])
    expect(exported.replayItems.every(item => item.inputFingerprint !== 'fp-no-receipt')).toBe(true)
  })

  it('persists durable attempt revocations on disk and excludes revoked entries on reload and export', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-revoke-'))
    try {
      const journalPath = join(dir, 'replay.jsonl')
      const buffer = new StratifiedReplayBuffer({ journalPath })
      buffer.record(makeRecord({
        turnSeq: 1,
        attemptId: 'ep1#a1',
        inputFingerprint: 'fp-bad',
        receipt: { dispatch: 'sent', outcome: 'verified', reasonCode: 'ok', text: 'ok' },
      }), 'W1')
      buffer.record(makeRecord({
        turnSeq: 2,
        attemptId: 'ep1#a2',
        inputFingerprint: 'fp-good',
        receipt: { dispatch: 'sent', outcome: 'verified', reasonCode: 'ok', text: 'ok' },
      }), 'W1')

      buffer.revokeAttempt('ep1#a1', 'user_correction')
      expect(buffer.isAttemptRevoked('ep1#a1')).toBe(true)
      expect(buffer.getAllEntries().map(e => e.record.inputFingerprint)).toEqual(['fp-good'])
      expect(buffer.getAllEntries({ includeRevoked: true })).toHaveLength(2)

      const reloaded = new StratifiedReplayBuffer({ journalPath })
      expect(reloaded.isAttemptRevoked('ep1#a1')).toBe(true)
      expect(reloaded.getAllEntries().map(e => e.record.inputFingerprint)).toEqual(['fp-good'])
      const exported = reloaded.exportContinualBatch({
        currentWindowId: 'W2',
        currentItems: [makeRecord({ turnSeq: 3, inputFingerprint: 'fp-cur' })],
        replayRatio: 0.5,
      })
      expect(exported.replayItems.map(i => i.inputFingerprint)).toEqual(['fp-good'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
