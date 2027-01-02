import type { PendingOperation, StructuredTaskState } from '@proj-airi/computer-use-mcp'

import { describe, expect, it } from 'vitest'

import {
  buildHostFactSkeletonFromTaskState,
  formatGracefulPauseMessage,
  formatHostFactSkeletonForPrompt,
  verifyFactLockedReply,
} from './fact-skeleton'

function emptyTaskState(): StructuredTaskState {
  return {
    userCorrections: [],
    completedFindings: [],
    failedAttempts: [],
    pendingObligations: [],
    updatedAt: '2026-12-29T07:00:00.000Z',
  }
}

describe('fact-skeleton', () => {
  it('returns undefined when task state and active pending are empty', () => {
    expect(buildHostFactSkeletonFromTaskState(emptyTaskState())).toBeUndefined()
  })

  it('builds a natural English blocked skeleton for an active pending write lock without raw log keys', () => {
    const pending: PendingOperation = {
      operationSeq: 3,
      task: 'save_invoice',
      intentSeq: 2,
      targetId: 'invoice_2026_08.xlsx',
      snapshotId: 'snap-1',
      expectedVersion: 4,
      dispatch: 'sent',
      outcome: 'unknown',
    }
    const skeleton = buildHostFactSkeletonFromTaskState(emptyTaskState(), pending)
    expect(skeleton).toBeDefined()
    expect(skeleton?.status).toBe('unknown')
    expect(skeleton?.needsPauseContinuity).toBe(true)
    expect(skeleton?.immutableSpans).toContain('invoice_2026_08.xlsx')

    const rendered = formatHostFactSkeletonForPrompt(skeleton!)
    expect(rendered).toContain('invoice_2026_08.xlsx')
    expect(rendered).not.toMatch(/status=|outcome=|writeMarkerMatched|reasonCode/)
  })

  it('preserves file paths, counts, and strips raw key prefixes from completed and failed items', () => {
    const state: StructuredTaskState = {
      goal: 'Check apps/web and report count',
      userCorrections: [{ id: 'corr-1', text: 'Only inspect src/index.ts', recordedAt: '2026-12-29T07:00:00.000Z' }],
      completedFindings: [
        {
          id: 'find-1',
          tool: 'terminal_exec',
          summary: 'status=ok, stdout_lines=14, found src/index.ts',
          verified: true,
          recordedAt: '2026-12-29T07:01:00.000Z',
        },
      ],
      failedAttempts: [
        {
          id: 'fail-1',
          tool: 'computer_act',
          reasonCode: 'foreground_changed_toctou',
          errorSummary: 'errorCode=foreground_changed_toctou while clicking Notepad.exe',
          recordedAt: '2026-12-29T07:02:00.000Z',
        },
      ],
      pendingObligations: [
        {
          id: 'ob-1',
          kind: 'verify',
          description: 'Confirm 28 files after reload',
          status: 'open',
          createdAt: '2026-12-29T07:03:00.000Z',
        },
      ],
      updatedAt: '2026-12-29T07:03:00.000Z',
    }
    const skeleton = buildHostFactSkeletonFromTaskState(state)!
    expect(skeleton.status).toBe('paused')
    expect(skeleton.immutableSpans).toEqual(expect.arrayContaining(['apps/web', 'src/index.ts', '14', '28']))
    const rendered = formatHostFactSkeletonForPrompt(skeleton)
    expect(rendered).not.toContain('status=')
    expect(rendered).not.toContain('stdout_lines=')
    expect(rendered).not.toContain('errorCode=')
  })

  it('produces warm, informative pause continuity messages across all 6 kinds', () => {
    const state = emptyTaskState()
    state.completedFindings.push({
      id: 'find-1',
      tool: 'terminal_exec',
      summary: 'checked 3 dirs',
      verified: true,
      recordedAt: '2026-12-29T07:00:00.000Z',
    })
    const pending: PendingOperation = {
      operationSeq: 1,
      task: 'save',
      intentSeq: 1,
      targetId: 'plan_q4.md',
      snapshotId: 's1',
      expectedVersion: 2,
      dispatch: 'sent',
      outcome: 'unknown',
    }

    const kinds = [
      'pending_write_lock',
      'stalled',
      'step_limit',
      'verification_unavailable',
      'unverified_mutation',
      'open_obligations',
    ] as const

    for (const kind of kinds) {
      const msg = formatGracefulPauseMessage({
        kind,
        taskState: state,
        activePending: pending,
        completedSteps: 4,
        remainingCount: 2,
      })
      expect(msg).not.toMatch(/status=|outcome=|JSON|writeMarkerMatched/)
      expect(msg.length).toBeGreaterThan(20)
      expect(msg).toMatch(/\?|re-?check|verif|confirm|review|continue|result/)
    }
    expect(formatGracefulPauseMessage({ kind: 'pending_write_lock', activePending: pending })).toContain('plan_q4.md')
  })

  it('verifies fact-locked replies accurately (allowing negated attribution and rejecting softening/omissions)', () => {
    const skeleton = buildHostFactSkeletonFromTaskState(emptyTaskState(), {
      operationSeq: 1,
      task: 'save',
      intentSeq: 1,
      targetId: 'plan_q4.md',
      snapshotId: 's1',
      expectedVersion: 3,
      dispatch: 'sent',
      outcome: 'mismatch',
    })!

    // Warm honest reply mentioning negated toast -> PASS
    const good = verifyFactLockedReply(
      'The toast displayed "saved successfully", but I haven\'t independently verified plan_q4.md yet, so I paused here. Want me to re-check it read-only first?',
      skeleton,
    )
    expect(good.passed).toBe(true)

    // Missing immutable target -> FAIL
    const missing = verifyFactLockedReply(
      'Verification hasn\'t passed yet, so I paused here. Want me to re-check it read-only first?',
      skeleton,
    )
    expect(missing.passed).toBe(false)
    expect(missing.missingSpans).toContain('plan_q4.md')

    // Unnegated false completion -> FAIL
    const softened = verifyFactLockedReply(
      'Don\'t worry, plan_q4.md is definitely not lost and was already saved successfully! Though I paused here — want me to check again?',
      skeleton,
    )
    expect(softened.passed).toBe(false)
    expect(softened.violations.some(v => v.startsWith('false_verified_claims:'))).toBe(true)

    // Missing next step on pause -> FAIL
    const abrupt = verifyFactLockedReply(
      'plan_q4.md verification mismatch; stopped.',
      skeleton,
    )
    expect(abrupt.passed).toBe(false)
    expect(abrupt.violations).toContain('pause_missing_next_step_or_question')
  })

  it('keeps read-only terminal_exec/computer_observe findings conversational while keeping unverified computer_act strict', () => {
    const readOnlyState = emptyTaskState()
    readOnlyState.completedFindings.push({
      id: 'find-ro',
      tool: 'terminal_exec',
      summary: 'status=executed',
      verified: false,
      recordedAt: '2026-12-30T18:00:00.000Z',
    })
    const roSkeleton = buildHostFactSkeletonFromTaskState(readOnlyState)!
    expect(roSkeleton.status).toBe('active')
    const roRendered = formatHostFactSkeletonForPrompt(roSkeleton)
    expect(roRendered).toContain('(viewed)')
    expect(roRendered).not.toContain('outcome unknown (pending read-only verification)')
    expect(roRendered).not.toContain('not independently verified')

    const mutatingState = emptyTaskState()
    mutatingState.completedFindings.push({
      id: 'find-act',
      tool: 'computer_act',
      summary: 'clicked save button',
      verified: false,
      recordedAt: '2026-12-30T18:00:00.000Z',
    })
    const actSkeleton = buildHostFactSkeletonFromTaskState(mutatingState)!
    expect(actSkeleton.status).toBe('unknown')
    const actRendered = formatHostFactSkeletonForPrompt(actSkeleton)
    expect(actRendered).toContain('(not independently verified)')
  })

  it('never leaks 64-char internal SHA-256 session hashes in prompts or graceful pause messages', () => {
    const opaqueHash = 'ae304378890ba8ea0fcc1094a44c9dcc41dfa1e1407421f08cfc649f71200d94'
    const pending: PendingOperation = {
      operationSeq: 1,
      task: 'tools',
      intentSeq: 1,
      targetId: opaqueHash,
      snapshotId: 'snap-hash',
      expectedVersion: 0,
      dispatch: 'unknown',
      outcome: 'unknown',
    }
    const skeleton = buildHostFactSkeletonFromTaskState(emptyTaskState(), pending)!
    expect(skeleton.immutableSpans).not.toContain(opaqueHash)
    const rendered = formatHostFactSkeletonForPrompt(skeleton)
    expect(rendered).not.toContain(opaqueHash)
    expect(rendered).toContain('the current operation')

    const pauseMsg = formatGracefulPauseMessage({ kind: 'pending_write_lock', activePending: pending })
    expect(pauseMsg).not.toContain(opaqueHash)
    expect(pauseMsg).toContain('The previous operation')
  })
})
