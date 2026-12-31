import type { DecisionInputSnapshot, DelegationAdvice, DelegationBinding } from './types'

import { describe, expect, it } from 'vitest'

import {
  createDelegationPacket,
  isExternalEgressAllowed,
  validateDelegationAdvice,
} from './delegation'

function makeSnapshot(overrides?: Partial<DecisionInputSnapshot>): DecisionInputSnapshot {
  return {
    scope: {
      project: 'airi',
      session: 'sess-1',
      generation: 1,
      task: 'analyze-bug',
    },
    revision: {
      intent: 2,
      evidence: 3,
      policy: 1,
      preference: 4,
      throughSeq: 10,
    },
    systemPrompt: 'Follow rules. Never reveal api_key=sk-supersecret1234567890.',
    userPrompt: [
      'Investigate crash in F:\\Users\\alice\\secret\\app.ts and /home/alice/.ssh/id_rsa',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456',
      'chat_history: user asked about passwords earlier',
      'personal_memory: likes tea and lives at private address',
      'Actual problem: null pointer in parser.',
    ].join('\n'),
    obligation: {
      kind: 'analysis',
      status: 'open',
      missing: ['root_cause'],
    },
    evidence: [
      {
        id: 'obs-1',
        source: 'readback',
        fact: 'Stack trace at C:\\repo\\src\\index.ts line 42 token=ghp_1234567890abcdef',
        targetId: 'parser',
        version: 2,
        observedAt: '2026-12-25T00:00:00.000Z',
        stale: false,
        ref: 'file:///C:/repo/src/index.ts',
      },
    ],
    userStance: {
      claim: 'I think /etc/shadow is involved',
      tone: 'negative',
      explicitOverride: false,
    },
    candidates: [
      { key: 'obs', actionKind: 'observe', label: 'Inspect logs' },
      { key: 'clar', actionKind: 'clarify', label: 'Ask user' },
    ],
    allowedKeys: ['obs'],
    missing: ['root_cause'],
    conflictBetweenVisibleSources: false,
    appliedSummary: {
      text: 'Long prior chat history summary with private context',
      coveredThroughSeq: 9,
      prefixHash: 'hash',
      intentRevision: 2,
      preferenceRevision: 4,
      generation: 1,
      task: 'analyze-bug',
      appliedAt: '2026-12-25T00:00:00.000Z',
    },
    inputFingerprint: 'fp-abc-123',
    ...overrides,
  }
}

function makeBinding(snapshot: DecisionInputSnapshot, overrides?: Partial<DelegationBinding>): DelegationBinding {
  return {
    requestId: 'req-del-1',
    scope: { ...snapshot.scope },
    revision: { ...snapshot.revision },
    inputFingerprint: snapshot.inputFingerprint,
    preferenceRevision: snapshot.revision.preference,
    issuedAt: '2026-12-25T00:00:00.000Z',
    expiresAt: '2026-12-25T00:05:00.000Z',
    ...overrides,
  }
}

describe('delegation policy, packet redaction, and advice validation', () => {
  it('enforces external egress policy gates by enabled flag and allowlists', () => {
    const scope = { project: 'airi', session: 'sess-1', generation: 1, task: 't1' }
    expect(isExternalEgressAllowed({ enabled: false }, scope)).toBe(false)
    expect(isExternalEgressAllowed({ enabled: true }, scope)).toBe(true)
    expect(isExternalEgressAllowed({ enabled: true, allowedProjects: ['other'] }, scope)).toBe(false)
    expect(isExternalEgressAllowed({ enabled: true, allowedSessions: ['sess-2'] }, scope)).toBe(false)
    expect(isExternalEgressAllowed({ enabled: true, allowedTasks: ['t2'] }, scope)).toBe(false)
    expect(isExternalEgressAllowed({
      enabled: true,
      allowedProjects: ['airi'],
      allowedSessions: ['sess-1'],
      allowedTasks: ['t1'],
    }, scope)).toBe(true)
  })

  it('throws when creating a delegation packet with disallowed egress', () => {
    const snapshot = makeSnapshot()
    const binding = makeBinding(snapshot)
    expect(() => createDelegationPacket(snapshot, binding, { enabled: false })).toThrow(/external_egress_not_allowed/)
  })

  it('default-strips chat history, absolute Windows/POSIX paths, personal memory, refs, and credentials', () => {
    const snapshot = makeSnapshot()
    const binding = makeBinding(snapshot)
    const packet = createDelegationPacket(snapshot, binding, { enabled: true })

    expect(packet.requestId).toBe('req-del-1')
    expect(packet.allowedActions).toEqual(['observe'])
    expect(packet.subproblem).not.toContain('F:\\Users\\alice')
    expect(packet.subproblem).not.toContain('/home/alice/.ssh/id_rsa')
    expect(packet.subproblem).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(packet.subproblem).not.toContain('passwords earlier')
    expect(packet.subproblem).not.toContain('likes tea')
    expect(packet.subproblem).toContain('Actual problem: null pointer in parser.')
    expect(packet.systemConstraints).not.toContain('sk-supersecret1234567890')
    expect(packet.evidenceSummaries[0]?.fact).not.toContain('C:\\repo\\src\\index.ts')
    expect(packet.evidenceSummaries[0]?.fact).not.toContain('ghp_1234567890abcdef')
    expect(packet.userStance?.claim).not.toContain('/etc/shadow')
    expect('appliedSummary' in packet).toBe(false)
    expect('ref' in packet.evidenceSummaries[0]!).toBe(false)
    expect(packet.redactedFields).toEqual(
      expect.arrayContaining(['chat_history', 'personal_memory', 'credentials', 'paths', 'evidence_refs']),
    )
  })

  it('accepts matching fresh advice and rejects expired, mismatched revision, or mismatched fingerprint', () => {
    const snapshot = makeSnapshot()
    const binding = makeBinding(snapshot)
    const advice: DelegationAdvice = {
      requestId: binding.requestId,
      revision: { ...snapshot.revision },
      inputFingerprint: snapshot.inputFingerprint,
      preferenceRevision: snapshot.revision.preference,
      adviceText: 'Check parser line 42.',
      suggestedActionKind: 'observe',
      producedAt: '2026-12-25T00:00:10.000Z',
    }
    const nowMs = Date.parse('2026-12-25T00:01:00.000Z')

    expect(
      validateDelegationAdvice(binding, advice, snapshot.revision, snapshot.inputFingerprint, { nowMs }),
    ).toEqual({ valid: true, advice })

    // Expired
    expect(
      validateDelegationAdvice(binding, advice, snapshot.revision, snapshot.inputFingerprint, {
        nowMs: Date.parse('2026-12-25T00:06:00.000Z'),
      }),
    ).toEqual({ valid: false, reason: 'delegation_expired' })

    // Stale preference revision
    expect(
      validateDelegationAdvice(
        binding,
        advice,
        { ...snapshot.revision, preference: snapshot.revision.preference + 1 },
        snapshot.inputFingerprint,
        { nowMs },
      ),
    ).toEqual({ valid: false, reason: 'binding_revision_mismatch' })

    // Advice revision mismatch
    expect(
      validateDelegationAdvice(
        binding,
        { ...advice, revision: { ...advice.revision, evidence: advice.revision.evidence + 1 } },
        snapshot.revision,
        snapshot.inputFingerprint,
        { nowMs },
      ),
    ).toEqual({ valid: false, reason: 'advice_revision_mismatch' })

    // Fingerprint mismatch
    expect(
      validateDelegationAdvice(
        binding,
        { ...advice, inputFingerprint: 'fp-stale' },
        snapshot.revision,
        snapshot.inputFingerprint,
        { nowMs },
      ),
    ).toEqual({ valid: false, reason: 'advice_fingerprint_mismatch' })

    // Request ID mismatch
    expect(
      validateDelegationAdvice(
        binding,
        { ...advice, requestId: 'req-other' },
        snapshot.revision,
        snapshot.inputFingerprint,
        { nowMs },
      ),
    ).toEqual({ valid: false, reason: 'request_id_mismatch' })
  })
})
