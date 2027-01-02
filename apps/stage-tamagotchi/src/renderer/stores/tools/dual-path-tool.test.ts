import type { McpExecutionOptions } from '@proj-airi/stage-ui/tools/mcp'

import type {
  DualPathDelegateOncePayload,
  DualPathDelegateOnceResponse,
  DualPathLibraryLookupPayload,
  DualPathLibraryLookupResponse,
  DualPathProjectActivatePayload,
  DualPathProjectActivateResponse,
  DualPathReadEvidencePayload,
  DualPathReadEvidenceResponse,
  DualPathStepPayload,
  DualPathStepResponse,
} from '../../../shared/eventa/dual-path'

import { reportDecisionEvidence } from '@proj-airi/core-agent'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  computeDualPathEvidenceDigest,
  createDualPathChatTool,
  createDualPathDelegateTool,
  createDualPathLibraryLookupTool,
  createDualPathProjectActivateTool,
  createDualPathReadEvidenceTool,
  DUAL_PATH_DECIDE_TOOL_NAME,
  DUAL_PATH_DELEGATE_TOOL_NAME,
  DUAL_PATH_LIBRARY_LOOKUP_TOOL_NAME,
  DUAL_PATH_PROJECT_ACTIVATE_TOOL_NAME,
  DUAL_PATH_READ_EVIDENCE_TOOL_NAME,
} from './dual-path-tool'

vi.mock('@proj-airi/core-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proj-airi/core-agent')>()
  return {
    ...actual,
    reportDecisionEvidence: vi.fn(),
  }
})

const mockedReportDecisionEvidence = vi.mocked(reportDecisionEvidence)

function makeOptions(overrides: Partial<McpExecutionOptions> = {}): McpExecutionOptions {
  return {
    messages: [],
    toolCallId: 'tool-call-1',
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

const sampleCandidates = [
  {
    key: 'obs_1',
    label: 'Observe screen',
    actionKind: 'observe' as const,
    toolName: 'computer_observe',
    args: { detail: 'summary' },
  },
  {
    key: 'act_1',
    label: 'Run command',
    actionKind: 'mutate' as const,
    toolName: 'terminal_exec',
    args: { command: 'dir' },
  },
]

describe('createDualPathChatTool', () => {
  beforeEach(() => {
    mockedReportDecisionEvidence.mockReset()
  })

  it('injects the bound registered requestId and ignores forged requestId in model args', async () => {
    const invokeStep = vi.fn(async (_payload: DualPathStepPayload): Promise<DualPathStepResponse> => ({
      ok: true,
      activePath: 'open-local',
      hostHandling: 'pass',
      candidateKey: 'obs_1',
      dispatched: true,
      adapterActive: true,
      adapterProfile: 'a5-t3',
      receipt: {
        executionId: 'exec-101',
        snapshotId: 'snap-202',
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'verified_ok',
        text: 'observation verified',
      },
    }))
    const resolveRequestId = vi.fn(() => 'req-trusted-42')
    const tool = createDualPathChatTool({ invokeStep, resolveRequestId })

    expect(tool.name).toBe(DUAL_PATH_DECIDE_TOOL_NAME)
    expect(tool.inputSchema).not.toHaveProperty('properties.requestId')
    expect(tool.inputSchema).not.toHaveProperty('properties.preferenceRevision')
    expect(tool.inputSchema).not.toHaveProperty('properties.delegation')

    const controller = new AbortController()
    const attribution = { sessionId: 'sess-1', turnId: 'turn-1', toolCallId: 'tool-call-1' }
    const options = makeOptions({ abortSignal: controller.signal, attribution })

    const rawOutput = await tool.execute({
      requestId: 'req-forged-999',
      preferenceRevision: 99,
      delegation: { bindingId: 'forged-delegation', allowed: true },
      attribution: { sessionId: 'evil', turnId: 'evil' },
      taskId: 'task-cross-turn-1',
      userStance: { claim: 'user thinks it saved', tone: 'positive' },
      systemPrompt: 'Pick one candidate key.',
      userPrompt: 'Check current screen.',
      candidates: sampleCandidates,
    } as Record<string, unknown>, options)

    expect(resolveRequestId).toHaveBeenCalledWith(options)
    expect(invokeStep).toHaveBeenCalledTimes(1)
    expect(invokeStep).toHaveBeenCalledWith({
      requestId: 'req-trusted-42',
      taskId: 'task-cross-turn-1',
      attribution,
      systemPrompt: 'Pick one candidate key.',
      userPrompt: 'Check current screen.',
      userStance: { claim: 'user thinks it saved', tone: 'positive' },
      candidates: sampleCandidates,
    }, { signal: controller.signal })
    const sentPayload = invokeStep.mock.calls[0][0] as unknown as Record<string, unknown>
    expect('preferenceRevision' in sentPayload).toBe(false)
    expect('delegation' in sentPayload).toBe(false)

    const parsed = JSON.parse(String(rawOutput)) as Record<string, unknown>
    expect(parsed).toMatchObject({
      ok: true,
      activePath: 'open-local',
      hostHandling: 'pass',
      candidateKey: 'obs_1',
      dispatched: true,
      adapterActive: true,
      adapterProfile: 'a5-t3',
      receipt: {
        executionId: 'exec-101',
        snapshotId: 'snap-202',
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'verified_ok',
        text: 'observation verified',
      },
    })
  })

  it('fails closed when no registered requestId exists without calling invokeStep', async () => {
    const invokeStep = vi.fn()
    const tool = createDualPathChatTool({
      invokeStep,
      resolveRequestId: () => undefined,
    })
    const options = makeOptions()

    const rawOutput = await tool.execute({
      requestId: 'forged-id',
      systemPrompt: 'Pick one.',
      userPrompt: 'Inspect.',
      candidates: sampleCandidates,
    } as Record<string, unknown>, options)

    expect(invokeStep).not.toHaveBeenCalled()
    expect(mockedReportDecisionEvidence).toHaveBeenCalledWith(options, { blocker: 'missing_request_id' })

    const parsed = JSON.parse(String(rawOutput)) as Record<string, unknown>
    expect(parsed).toMatchObject({
      ok: false,
      hostHandling: 'rejected',
      dispatched: false,
      reason: 'missing_request_id',
    })
    expect(String(parsed.error)).toMatch(/request ID/i)
  })

  it('fails closed when abortSignal is already aborted without calling invokeStep', async () => {
    const invokeStep = vi.fn()
    const tool = createDualPathChatTool({
      invokeStep,
      resolveRequestId: () => 'req-trusted-1',
    })
    const controller = new AbortController()
    controller.abort(new Error('user cancelled'))
    const options = makeOptions({ abortSignal: controller.signal })

    const rawOutput = await tool.execute({
      systemPrompt: 'Pick one.',
      userPrompt: 'Inspect.',
      candidates: sampleCandidates,
    }, options)

    expect(invokeStep).not.toHaveBeenCalled()
    expect(mockedReportDecisionEvidence).not.toHaveBeenCalled()

    const parsed = JSON.parse(String(rawOutput)) as Record<string, unknown>
    expect(parsed).toMatchObject({
      ok: false,
      hostHandling: 'rejected',
      dispatched: false,
      reason: 'aborted',
    })
    expect(String(parsed.error)).toContain('user cancelled')
  })

  it('propagates digest on verified receipt and blocker on pending_write_locked, mismatch, rejected, and errors', async () => {
    const invokeStep = vi.fn<(payload: DualPathStepPayload) => Promise<DualPathStepResponse>>()
    const tool = createDualPathChatTool({
      invokeStep,
      resolveRequestId: () => 'req-evidence-1',
    })
    const options = makeOptions()

    // 1. Verified receipt -> digest
    const verifiedRes: DualPathStepResponse = {
      ok: true,
      activePath: 'open-local',
      hostHandling: 'enforce',
      candidateKey: 'obs_1',
      dispatched: true,
      adapterActive: true,
      adapterProfile: 'a5-t3',
      receipt: {
        executionId: 'exec-v1',
        snapshotId: 'snap-v1',
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'verified_ok',
        text: 'ok',
      },
    }
    invokeStep.mockResolvedValueOnce(verifiedRes)
    await tool.execute({ systemPrompt: 's', userPrompt: 'u', candidates: sampleCandidates }, options)
    const expectedDigest = computeDualPathEvidenceDigest(verifiedRes)
    expect(expectedDigest).toMatch(/^dp:[0-9a-f]{16}$/)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { digest: expectedDigest })

    // 2. Sent + not_attempted (non-unknown) -> digest
    const sentRes: DualPathStepResponse = {
      ok: true,
      activePath: 'closed-api',
      hostHandling: 'pass',
      candidateKey: 'obs_1',
      dispatched: true,
      receipt: {
        executionId: 'exec-s1',
        dispatch: 'sent',
        outcome: 'not_attempted',
        reasonCode: 'sent_only',
        text: 'sent',
      },
    }
    invokeStep.mockResolvedValueOnce(sentRes)
    await tool.execute({ systemPrompt: 's', userPrompt: 'u', candidates: sampleCandidates }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { digest: computeDualPathEvidenceDigest(sentRes) })

    // 3. pending_write_locked -> blocker
    invokeStep.mockResolvedValueOnce({
      ok: false,
      activePath: 'open-local',
      dispatched: false,
      reason: 'pending_write_locked',
    })
    await tool.execute({ systemPrompt: 's', userPrompt: 'u', candidates: sampleCandidates }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { blocker: 'pending_write_locked' })

    // 4. mismatch receipt -> blocker
    invokeStep.mockResolvedValueOnce({
      ok: true,
      activePath: 'closed-api',
      hostHandling: 'pass',
      candidateKey: 'act_1',
      dispatched: true,
      receipt: {
        executionId: 'exec-m1',
        dispatch: 'sent',
        outcome: 'mismatch',
        reasonCode: 'state_mismatch',
        text: 'mismatch',
      },
    })
    await tool.execute({ systemPrompt: 's', userPrompt: 'u', candidates: sampleCandidates }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { blocker: 'state_mismatch' })

    // 5. hostHandling === 'rejected' -> blocker
    invokeStep.mockResolvedValueOnce({
      ok: true,
      activePath: 'open-local',
      hostHandling: 'rejected',
      dispatched: false,
      error: 'policy_denied',
    })
    await tool.execute({ systemPrompt: 's', userPrompt: 'u', candidates: sampleCandidates }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { blocker: 'policy_denied' })

    // 6. thrown invoke error -> blocker + ok: false JSON summary
    invokeStep.mockRejectedValueOnce(new Error('IPC disconnected'))
    const errOut = await tool.execute({ systemPrompt: 's', userPrompt: 'u', candidates: sampleCandidates }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { blocker: 'IPC disconnected' })
    expect(JSON.parse(String(errOut))).toMatchObject({
      ok: false,
      dispatched: false,
      reason: 'invoke_error',
      error: 'IPC disconnected',
    })
  })

  it('returns structured JSON string summarizing path, adapterActive, hostHandling, and receipt', async () => {
    const invokeStep = vi.fn(async (): Promise<DualPathStepResponse> => ({
      ok: true,
      activePath: 'closed-api',
      hostHandling: 'deterministic_recovery',
      candidateKey: 'obs_1',
      dispatched: true,
      adapterActive: false,
      adapterProfile: undefined,
      receipt: {
        executionId: 'exec-rec-1',
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'recovered',
        text: 'recovered state',
      },
    }))
    const tool = createDualPathChatTool({
      invokeStep,
      resolveRequestId: () => 'req-summary-1',
    })

    const raw = await tool.execute({
      systemPrompt: 'Choose next step.',
      userPrompt: 'Recover pending op.',
      candidates: sampleCandidates,
    }, makeOptions())

    expect(typeof raw).toBe('string')
    expect(JSON.parse(String(raw))).toEqual({
      ok: true,
      activePath: 'closed-api',
      hostHandling: 'deterministic_recovery',
      candidateKey: 'obs_1',
      dispatched: true,
      adapterActive: false,
      adapterProfile: null,
      receipt: {
        executionId: 'exec-rec-1',
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'recovered',
        text: 'recovered state',
      },
      reason: null,
      error: null,
    })
  })
})

describe('createDualPathDelegateTool', () => {
  beforeEach(() => {
    mockedReportDecisionEvidence.mockReset()
  })

  it('binds Host requestId and attribution and strips forged fields', async () => {
    const invokeDelegate = vi.fn(async (_payload: DualPathDelegateOncePayload): Promise<DualPathDelegateOnceResponse> => ({
      ok: true,
      activePath: 'open-local',
      accepted: true,
      candidateKey: 'obs_1',
      advice: { adviceText: 'Observe target state before retrying.' },
      redactedFieldCount: 2,
    }))
    const resolveRequestId = vi.fn(() => 'req-host-delegate-7')
    const tool = createDualPathDelegateTool({ invokeDelegate, resolveRequestId })

    expect(tool.name).toBe(DUAL_PATH_DELEGATE_TOOL_NAME)
    expect(tool.inputSchema).not.toHaveProperty('properties.requestId')
    expect(tool.inputSchema).not.toHaveProperty('properties.attribution')

    const controller = new AbortController()
    const attribution = { sessionId: 'sess-del', turnId: 'turn-del', toolCallId: 'tc-del' }
    const options = makeOptions({ abortSignal: controller.signal, attribution })

    const raw = await tool.execute({
      requestId: 'forged-req',
      attribution: { sessionId: 'evil', turnId: 'evil' },
      systemPrompt: 'Read-only advice.',
      userPrompt: 'Need unblock hint.',
      scope: 'stall_help',
      allowExternalEgress: true,
      candidates: sampleCandidates,
    } as Record<string, unknown>, options)

    expect(invokeDelegate).toHaveBeenCalledWith({
      requestId: 'req-host-delegate-7',
      attribution,
      systemPrompt: 'Read-only advice.',
      userPrompt: 'Need unblock hint.',
      scope: 'stall_help',
      allowExternalEgress: true,
      candidates: sampleCandidates,
    }, { signal: controller.signal })
    expect(mockedReportDecisionEvidence).not.toHaveBeenCalled()
    expect(JSON.parse(String(raw))).toEqual({
      ok: true,
      activePath: 'open-local',
      accepted: true,
      candidateKey: 'obs_1',
      advice: { adviceText: 'Observe target state before retrying.' },
      redactedFieldCount: 2,
      reason: null,
      error: null,
    })
  })

  it('fails closed when requestId is missing or abortSignal is aborted', async () => {
    const invokeDelegate = vi.fn()
    const tool = createDualPathDelegateTool({
      invokeDelegate,
      resolveRequestId: () => undefined,
    })
    const options = makeOptions()

    const missingRaw = await tool.execute({
      requestId: 'forged-id',
      systemPrompt: 's',
      userPrompt: 'u',
    } as Record<string, unknown>, options)
    expect(invokeDelegate).not.toHaveBeenCalled()
    expect(mockedReportDecisionEvidence).toHaveBeenCalledWith(options, { blocker: 'missing_request_id' })
    expect(JSON.parse(String(missingRaw))).toMatchObject({ ok: false, accepted: false, reason: 'missing_request_id' })

    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const abortedRaw = await tool.execute({ systemPrompt: 's', userPrompt: 'u' }, makeOptions({ abortSignal: controller.signal }))
    expect(invokeDelegate).not.toHaveBeenCalled()
    expect(JSON.parse(String(abortedRaw))).toMatchObject({ ok: false, accepted: false, reason: 'aborted' })
  })

  it('reports blocker on rejected delegation or IPC failure', async () => {
    const invokeDelegate = vi.fn<(payload: DualPathDelegateOncePayload) => Promise<DualPathDelegateOnceResponse>>()
    const tool = createDualPathDelegateTool({
      invokeDelegate,
      resolveRequestId: () => 'req-del-2',
    })
    const options = makeOptions()

    invokeDelegate.mockResolvedValueOnce({
      ok: false,
      activePath: 'open-local',
      accepted: false,
      reason: 'external_delegation_disabled',
    })
    await tool.execute({ systemPrompt: 's', userPrompt: 'u' }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { blocker: 'external_delegation_disabled' })

    invokeDelegate.mockRejectedValueOnce(new Error('IPC lost'))
    const errRaw = await tool.execute({ systemPrompt: 's', userPrompt: 'u' }, options)
    expect(mockedReportDecisionEvidence).toHaveBeenLastCalledWith(options, { blocker: 'IPC lost' })
    expect(JSON.parse(String(errRaw))).toMatchObject({ ok: false, accepted: false, reason: 'invoke_error', error: 'IPC lost' })
  })
})

describe('createDualPathReadEvidenceTool', () => {
  it('uses trusted sessionId from attribution and ignores forged sessionId', async () => {
    const invokeReadEvidence = vi.fn(async (_payload: DualPathReadEvidencePayload): Promise<DualPathReadEvidenceResponse> => ({
      ok: true,
      entry: {
        evidenceId: 'ev-3',
        tool: 'terminal_exec',
        redactedContent: 'output [REDACTED]',
        totalChars: 17,
        truncated: false,
        recordedAt: '2026-12-25T16:00:00.000Z',
      },
    }))
    const tool = createDualPathReadEvidenceTool({ invokeReadEvidence })

    expect(tool.name).toBe(DUAL_PATH_READ_EVIDENCE_TOOL_NAME)
    expect(tool.inputSchema).not.toHaveProperty('properties.sessionId')

    const controller = new AbortController()
    const raw = await tool.execute({
      sessionId: 'evil-session',
      evidenceId: 'ev-3',
      offset: 0,
      maxChars: 500,
    } as Record<string, unknown>, makeOptions({
      abortSignal: controller.signal,
      attribution: { sessionId: 'trusted-session', turnId: 'turn-1', toolCallId: 'tc-1' },
    }))

    expect(invokeReadEvidence).toHaveBeenCalledWith({
      sessionId: 'trusted-session',
      evidenceId: 'ev-3',
      offset: 0,
      maxChars: 500,
    }, { signal: controller.signal })
    expect(JSON.parse(String(raw))).toMatchObject({
      ok: true,
      entry: { evidenceId: 'ev-3', tool: 'terminal_exec' },
      error: null,
    })
  })

  it('uses fallback resolveSessionId and fails closed when unavailable or invalid', async () => {
    const invokeReadEvidence = vi.fn(async (): Promise<DualPathReadEvidenceResponse> => ({ ok: true }))
    const fallbackTool = createDualPathReadEvidenceTool({
      invokeReadEvidence,
      resolveSessionId: () => 'fallback-session',
    })
    await fallbackTool.execute({ evidenceId: 'ev-1' }, makeOptions())
    expect(invokeReadEvidence).toHaveBeenCalledWith({ sessionId: 'fallback-session', evidenceId: 'ev-1' }, { signal: expect.any(AbortSignal) })

    const noSessionTool = createDualPathReadEvidenceTool({ invokeReadEvidence })
    const res = await noSessionTool.execute({ evidenceId: 'ev-1' }, makeOptions())
    expect(JSON.parse(String(res))).toMatchObject({ ok: false, entry: null })

    const badArgs = await fallbackTool.execute({ evidenceId: '' }, makeOptions())
    expect(JSON.parse(String(badArgs))).toMatchObject({ ok: false, entry: null })
  })
})

describe('createDualPathLibraryLookupTool', () => {
  it('validates arguments and invokes lookup', async () => {
    const invokeLookup = vi.fn(async (_payload: DualPathLibraryLookupPayload): Promise<DualPathLibraryLookupResponse> => ({
      ok: true,
      mode: 'search',
      cards: [{
        id: 'win-list-drive-shallow',
        title: 'List the top level of drives or large directories first',
        lane: 'terminal',
        source: 'builtin',
        doText: 'Get-ChildItem -LiteralPath \'E:\\\' -Force',
        avoidText: 'full-drive -Recurse',
        whyText: 'avoid the 15s timeout',
      }],
    }))
    const tool = createDualPathLibraryLookupTool({ invokeLookup })
    expect(tool.name).toBe(DUAL_PATH_LIBRARY_LOOKUP_TOOL_NAME)

    const raw = await tool.execute({ query: 'E drive timeout', lane: 'terminal', limit: 2 }, makeOptions())
    expect(invokeLookup).toHaveBeenCalledWith(
      { query: 'E drive timeout', lane: 'terminal', limit: 2 },
      { signal: expect.any(AbortSignal) },
    )
    expect(JSON.parse(String(raw))).toMatchObject({
      ok: true,
      mode: 'search',
      cards: [{ id: 'win-list-drive-shallow' }],
      error: null,
    })

    const bad = await tool.execute({ limit: 99 }, makeOptions())
    expect(JSON.parse(String(bad))).toMatchObject({ ok: false, cards: [] })
  })
})

describe('createDualPathProjectActivateTool', () => {
  it('validates arguments, invokes activate, and reports evidence digest', async () => {
    const invokeActivate = vi.fn(async (_payload: DualPathProjectActivatePayload): Promise<DualPathProjectActivateResponse> => ({
      ok: true,
      mode: 'core',
      detail: {
        id: 'proj-alpha',
        name: 'Alpha',
        whenToUse: 'Activate when Alpha is involved',
        role: 'Track Alpha decisions',
        coupledWith: ['proj-beta'],
        couplingNotes: [{ targetId: 'proj-beta', contract: 'shared config schema' }],
        intentRevision: 2,
        updatedAt: '2026-12-31T08:00:00.000Z',
        archiveSections: ['archive-1'],
        coreSummary: '- [user] port 8080',
        evidenceIds: ['ev-12'],
      },
    }))
    const tool = createDualPathProjectActivateTool({ invokeActivate })
    expect(tool.name).toBe(DUAL_PATH_PROJECT_ACTIVATE_TOOL_NAME)

    const raw = await tool.execute({ projectId: 'proj-alpha' }, makeOptions())
    expect(invokeActivate).toHaveBeenCalledWith(
      { projectId: 'proj-alpha' },
      { signal: expect.any(AbortSignal) },
    )
    expect(JSON.parse(String(raw))).toMatchObject({
      ok: true,
      mode: 'core',
      detail: { id: 'proj-alpha', coupledWith: ['proj-beta'] },
      error: null,
    })
    expect(mockedReportDecisionEvidence).toHaveBeenCalledWith(
      expect.anything(),
      { digest: 'project:core:proj-alpha' },
    )

    const bad = await tool.execute({ limit: 99 }, makeOptions())
    expect(JSON.parse(String(bad))).toMatchObject({ ok: false, mode: 'index' })
  })
})
