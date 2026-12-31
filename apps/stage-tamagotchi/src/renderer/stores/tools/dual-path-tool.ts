import type { McpExecutionOptions, McpRuntimeTool } from '@proj-airi/stage-ui/tools/mcp'
import type { JSONSchema7 } from '@xsai/text'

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

import { errorMessageFrom } from '@moeru/std'
import { reportDecisionEvidence } from '@proj-airi/core-agent'
import { tool } from '@xsai/text'

import * as v from 'valibot'

export const DUAL_PATH_DECIDE_TOOL_NAME = 'dual_path_decide'
export const DUAL_PATH_DELEGATE_TOOL_NAME = 'dual_path_delegate'
export const DUAL_PATH_READ_EVIDENCE_TOOL_NAME = 'dual_path_read_evidence'
export const DUAL_PATH_LIBRARY_LOOKUP_TOOL_NAME = 'dual_path_library_lookup'
export const DUAL_PATH_PROJECT_ACTIVATE_TOOL_NAME = 'dual_path_project_activate'

const dualPathCandidateActionKindSchema = v.picklist([
  'observe',
  'mutate',
  'get_receipt',
  'report_verified',
  'report_unverified',
  'clarify',
])

const dualPathCandidateSchema = v.object({
  key: v.pipe(v.string(), v.minLength(1)),
  label: v.string(),
  actionKind: dualPathCandidateActionKindSchema,
  toolName: v.optional(v.string()),
  args: v.optional(v.record(v.string(), v.unknown())),
})

const dualPathUserStanceSchema = v.object({
  claim: v.optional(v.string()),
  tone: v.optional(v.picklist(['neutral', 'positive', 'negative'])),
  explicitOverride: v.optional(v.boolean()),
})

export const dualPathDecideArgsSchema = v.object({
  systemPrompt: v.string(),
  userPrompt: v.string(),
  taskId: v.optional(v.pipe(v.string(), v.minLength(1))),
  userStance: v.optional(dualPathUserStanceSchema),
  candidates: v.pipe(v.array(dualPathCandidateSchema), v.minLength(1)),
})

export type DualPathDecideArgs = v.InferOutput<typeof dualPathDecideArgsSchema>

export interface DualPathChatToolDeps {
  invokeStep: (
    payload: DualPathStepPayload,
    options?: { signal?: AbortSignal },
  ) => Promise<DualPathStepResponse>
  resolveRequestId: (options?: McpExecutionOptions) => string | undefined
}

const dualPathDecideJsonSchema: JSONSchema7 = {
  type: 'object',
  additionalProperties: false,
  required: ['systemPrompt', 'userPrompt', 'candidates'],
  properties: {
    systemPrompt: {
      type: 'string',
      description: 'System prompt framing the single-step candidate selection.',
    },
    userPrompt: {
      type: 'string',
      description: 'Current user/task prompt and observations for candidate selection.',
    },
    taskId: {
      type: 'string',
      minLength: 1,
      description: 'Optional cross-turn task identity decoupled from the Host-bound requestId.',
    },
    userStance: {
      type: 'object',
      additionalProperties: false,
      description: 'Optional user stance isolated from factual evidence.',
      properties: {
        claim: { type: 'string' },
        tone: { type: 'string', enum: ['neutral', 'positive', 'negative'] },
        explicitOverride: { type: 'boolean' },
      },
    },
    candidates: {
      type: 'array',
      minItems: 1,
      description: 'Bounded candidate actions the active dual-path model may choose from.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'label', 'actionKind'],
        properties: {
          key: { type: 'string', minLength: 1 },
          label: { type: 'string' },
          actionKind: {
            type: 'string',
            enum: ['observe', 'mutate', 'get_receipt', 'report_verified', 'report_unverified', 'clarify'],
          },
          toolName: { type: 'string' },
          args: {
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
  },
}

/** Pure-JS deterministic digest safe for browser and Electron renderer environments. */
export function computeDualPathEvidenceDigest(response: DualPathStepResponse): string {
  const material = JSON.stringify([
    response.receipt?.executionId ?? '',
    response.receipt?.snapshotId ?? '',
    response.receipt?.reasonCode ?? '',
    response.candidateKey ?? '',
    response.receipt?.outcome ?? '',
    response.receipt?.dispatch ?? '',
  ])
  let h1 = 0x811C9DC5
  let h2 = 0x01000193
  for (let i = 0; i < material.length; i++) {
    const ch = material.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + i
    h2 = Math.imul(h2, 0x85EBCA6B)
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0')
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0')
  return `dp:${part1}${part2}`
}

function formatDualPathSummary(summary: {
  ok: boolean
  activePath?: DualPathStepResponse['activePath']
  hostHandling?: DualPathStepResponse['hostHandling']
  candidateKey?: DualPathStepResponse['candidateKey']
  dispatched?: boolean
  adapterActive?: boolean
  adapterProfile?: string
  receipt?: DualPathStepResponse['receipt']
  reason?: string
  error?: string
}): string {
  return JSON.stringify({
    ok: summary.ok,
    activePath: summary.activePath ?? null,
    hostHandling: summary.hostHandling ?? null,
    candidateKey: summary.candidateKey ?? null,
    dispatched: summary.dispatched ?? false,
    adapterActive: summary.adapterActive ?? false,
    adapterProfile: summary.adapterProfile ?? null,
    receipt: summary.receipt ?? null,
    reason: summary.reason ?? null,
    error: summary.error ?? null,
  })
}

function resolveAbortSignal(options?: McpExecutionOptions): AbortSignal | undefined {
  return options?.signal ?? (options as { abortSignal?: AbortSignal } | undefined)?.abortSignal
}

export function createDualPathChatTool(deps: DualPathChatToolDeps): McpRuntimeTool {
  return tool({
    name: DUAL_PATH_DECIDE_TOOL_NAME,
    description: 'Run one Host-governed dual-path candidate decision step (closed-api or open-local) bound to the active chat request. Never pass requestId.',
    inputSchema: dualPathDecideJsonSchema,
    strict: false,
    execute: async (input: unknown, options?: McpExecutionOptions) => {
      const signal = resolveAbortSignal(options)
      if (signal?.aborted) {
        return formatDualPathSummary({
          ok: false,
          dispatched: false,
          hostHandling: 'rejected',
          reason: 'aborted',
          error: errorMessageFrom(signal.reason) ?? 'Decision step aborted before dispatch.',
        })
      }

      const requestId = deps.resolveRequestId(options)
      if (!requestId) {
        if (options)
          reportDecisionEvidence(options, { blocker: 'missing_request_id' })
        return formatDualPathSummary({
          ok: false,
          dispatched: false,
          hostHandling: 'rejected',
          reason: 'missing_request_id',
          error: 'No registered chat request ID is available for dual_path_decide.',
        })
      }

      const parsed = v.safeParse(dualPathDecideArgsSchema, input)
      if (!parsed.success) {
        const message = parsed.issues.map(issue => issue.message).join('; ') || 'Invalid dual_path_decide arguments.'
        if (options)
          reportDecisionEvidence(options, { blocker: 'invalid_arguments' })
        return formatDualPathSummary({
          ok: false,
          dispatched: false,
          hostHandling: 'rejected',
          reason: 'invalid_arguments',
          error: message,
        })
      }

      // Build the IPC payload strictly from validated model fields plus the Host-bound requestId
      // (and trusted runtime attribution when present). Any forged requestId, preferenceRevision,
      // or delegation fields supplied by the model are stripped/ignored.
      const payload: DualPathStepPayload = {
        requestId,
        ...(parsed.output.taskId !== undefined ? { taskId: parsed.output.taskId } : {}),
        ...(options?.attribution ? { attribution: options.attribution } : {}),
        systemPrompt: parsed.output.systemPrompt,
        userPrompt: parsed.output.userPrompt,
        ...(parsed.output.userStance !== undefined
          ? {
              userStance: {
                ...(parsed.output.userStance.claim !== undefined ? { claim: parsed.output.userStance.claim } : {}),
                ...(parsed.output.userStance.tone !== undefined ? { tone: parsed.output.userStance.tone } : {}),
                ...(parsed.output.userStance.explicitOverride !== undefined ? { explicitOverride: parsed.output.userStance.explicitOverride } : {}),
              },
            }
          : {}),
        candidates: parsed.output.candidates.map(candidate => ({
          key: candidate.key,
          label: candidate.label,
          actionKind: candidate.actionKind,
          ...(candidate.toolName !== undefined ? { toolName: candidate.toolName } : {}),
          ...(candidate.args !== undefined ? { args: candidate.args } : {}),
        })),
      }

      let response: DualPathStepResponse
      try {
        response = await deps.invokeStep(payload, { signal })
      }
      catch (error) {
        const errorText = errorMessageFrom(error) ?? 'Dual-path step invocation failed.'
        if (options)
          reportDecisionEvidence(options, { blocker: errorText })
        return formatDualPathSummary({
          ok: false,
          dispatched: false,
          reason: 'invoke_error',
          error: errorText,
        })
      }

      if (options) {
        if (response.receipt?.outcome === 'verified') {
          reportDecisionEvidence(options, { digest: computeDualPathEvidenceDigest(response) })
        }
        else if (
          !response.ok
          || response.hostHandling === 'rejected'
          || response.receipt?.outcome === 'mismatch'
          || response.reason === 'pending_write_locked'
        ) {
          reportDecisionEvidence(options, {
            blocker: response.reason ?? response.receipt?.reasonCode ?? response.error ?? 'dual_path_blocked',
          })
        }
        else if (response.receipt?.dispatch === 'sent' && response.receipt.outcome !== 'unknown') {
          reportDecisionEvidence(options, { digest: computeDualPathEvidenceDigest(response) })
        }
      }

      return formatDualPathSummary({
        ok: response.ok,
        activePath: response.activePath,
        hostHandling: response.hostHandling,
        candidateKey: response.candidateKey,
        dispatched: response.dispatched,
        adapterActive: response.adapterActive,
        adapterProfile: response.adapterProfile,
        receipt: response.receipt,
        reason: response.reason,
        error: response.error,
      })
    },
  })
}

export const dualPathDelegateArgsSchema = v.object({
  systemPrompt: v.string(),
  userPrompt: v.string(),
  taskId: v.optional(v.pipe(v.string(), v.minLength(1))),
  scope: v.optional(v.string()),
  userStance: v.optional(dualPathUserStanceSchema),
  candidates: v.optional(v.pipe(v.array(dualPathCandidateSchema), v.minLength(1))),
  allowExternalEgress: v.optional(v.boolean()),
})

export type DualPathDelegateArgs = v.InferOutput<typeof dualPathDelegateArgsSchema>

export interface DualPathDelegateToolDeps {
  invokeDelegate: (
    payload: DualPathDelegateOncePayload,
    options?: { signal?: AbortSignal },
  ) => Promise<DualPathDelegateOnceResponse>
  resolveRequestId: (options?: McpExecutionOptions) => string | undefined
}

const dualPathDelegateJsonSchema: JSONSchema7 = {
  type: 'object',
  additionalProperties: false,
  required: ['systemPrompt', 'userPrompt'],
  properties: {
    systemPrompt: {
      type: 'string',
      description: 'Constraints framing the single-shot redacted read-only consultation.',
    },
    userPrompt: {
      type: 'string',
      description: 'Concise subproblem statement (no raw secrets or full conversation history).',
    },
    taskId: {
      type: 'string',
      minLength: 1,
      description: 'Optional cross-turn task identity decoupled from the Host-bound requestId.',
    },
    scope: {
      type: 'string',
      description: 'Optional short subproblem scope tag for audit logging.',
    },
    userStance: {
      type: 'object',
      additionalProperties: false,
      description: 'Optional user stance isolated from factual evidence.',
      properties: {
        claim: { type: 'string' },
        tone: { type: 'string', enum: ['neutral', 'positive', 'negative'] },
        explicitOverride: { type: 'boolean' },
      },
    },
    candidates: {
      type: 'array',
      minItems: 1,
      description: 'Optional bounded candidate actions for read-only advice.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'label', 'actionKind'],
        properties: {
          key: { type: 'string', minLength: 1 },
          label: { type: 'string' },
          actionKind: {
            type: 'string',
            enum: ['observe', 'mutate', 'get_receipt', 'report_verified', 'report_unverified', 'clarify'],
          },
          toolName: { type: 'string' },
          args: {
            type: 'object',
            additionalProperties: true,
          },
        },
      },
    },
    allowExternalEgress: {
      type: 'boolean',
      description: 'Whether external egress is requested (still enforced by Host feature flags).',
    },
  },
}

function formatDelegateSummary(summary: {
  ok: boolean
  activePath?: DualPathDelegateOnceResponse['activePath']
  accepted?: boolean
  candidateKey?: string
  advice?: Record<string, unknown>
  redactedFieldCount?: number
  reason?: string
  error?: string
}): string {
  return JSON.stringify({
    ok: summary.ok,
    activePath: summary.activePath ?? null,
    accepted: summary.accepted ?? false,
    candidateKey: summary.candidateKey ?? null,
    advice: summary.advice ?? null,
    redactedFieldCount: summary.redactedFieldCount ?? 0,
    reason: summary.reason ?? null,
    error: summary.error ?? null,
  })
}

export function createDualPathDelegateTool(deps: DualPathDelegateToolDeps): McpRuntimeTool {
  return tool({
    name: DUAL_PATH_DELEGATE_TOOL_NAME,
    description: 'Request single-shot redacted read-only advice from the external advisor model bound to the active chat request. Never pass requestId or attribution.',
    inputSchema: dualPathDelegateJsonSchema,
    strict: false,
    execute: async (input: unknown, options?: McpExecutionOptions) => {
      const signal = resolveAbortSignal(options)
      if (signal?.aborted) {
        return formatDelegateSummary({
          ok: false,
          accepted: false,
          reason: 'aborted',
          error: errorMessageFrom(signal.reason) ?? 'Delegation aborted before dispatch.',
        })
      }

      const requestId = deps.resolveRequestId(options)
      if (!requestId) {
        if (options)
          reportDecisionEvidence(options, { blocker: 'missing_request_id' })
        return formatDelegateSummary({
          ok: false,
          accepted: false,
          reason: 'missing_request_id',
          error: 'No registered chat request ID is available for dual_path_delegate.',
        })
      }

      const parsed = v.safeParse(dualPathDelegateArgsSchema, input)
      if (!parsed.success) {
        const message = parsed.issues.map(issue => issue.message).join('; ') || 'Invalid dual_path_delegate arguments.'
        if (options)
          reportDecisionEvidence(options, { blocker: 'invalid_arguments' })
        return formatDelegateSummary({
          ok: false,
          accepted: false,
          reason: 'invalid_arguments',
          error: message,
        })
      }

      // Strictly bind requestId and attribution from Host runtime — ignore any model-forged IDs.
      const payload: DualPathDelegateOncePayload = {
        requestId,
        ...(parsed.output.taskId !== undefined ? { taskId: parsed.output.taskId } : {}),
        ...(options?.attribution ? { attribution: options.attribution } : {}),
        systemPrompt: parsed.output.systemPrompt,
        userPrompt: parsed.output.userPrompt,
        ...(parsed.output.scope !== undefined ? { scope: parsed.output.scope } : {}),
        ...(parsed.output.allowExternalEgress !== undefined ? { allowExternalEgress: parsed.output.allowExternalEgress } : {}),
        ...(parsed.output.userStance !== undefined
          ? {
              userStance: {
                ...(parsed.output.userStance.claim !== undefined ? { claim: parsed.output.userStance.claim } : {}),
                ...(parsed.output.userStance.tone !== undefined ? { tone: parsed.output.userStance.tone } : {}),
                ...(parsed.output.userStance.explicitOverride !== undefined ? { explicitOverride: parsed.output.userStance.explicitOverride } : {}),
              },
            }
          : {}),
        ...(parsed.output.candidates !== undefined
          ? {
              candidates: parsed.output.candidates.map(candidate => ({
                key: candidate.key,
                label: candidate.label,
                actionKind: candidate.actionKind,
                ...(candidate.toolName !== undefined ? { toolName: candidate.toolName } : {}),
                ...(candidate.args !== undefined ? { args: candidate.args } : {}),
              })),
            }
          : {}),
      }

      let response: DualPathDelegateOnceResponse
      try {
        response = await deps.invokeDelegate(payload, { signal })
      }
      catch (error) {
        const errorText = errorMessageFrom(error) ?? 'Dual-path delegation invocation failed.'
        if (options)
          reportDecisionEvidence(options, { blocker: errorText })
        return formatDelegateSummary({
          ok: false,
          accepted: false,
          reason: 'invoke_error',
          error: errorText,
        })
      }

      if (options && (!response.ok || !response.accepted)) {
        reportDecisionEvidence(options, {
          blocker: response.reason ?? response.error ?? 'delegation_rejected',
        })
      }

      return formatDelegateSummary({
        ok: response.ok,
        activePath: response.activePath,
        accepted: response.accepted,
        candidateKey: response.candidateKey,
        advice: response.advice,
        redactedFieldCount: response.redactedFieldCount,
        reason: response.reason,
        error: response.error,
      })
    },
  })
}

export const dualPathReadEvidenceArgsSchema = v.object({
  evidenceId: v.pipe(v.string(), v.minLength(1)),
  offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  maxChars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
})

export type DualPathReadEvidenceArgs = v.InferOutput<typeof dualPathReadEvidenceArgsSchema>

export interface DualPathReadEvidenceToolDeps {
  invokeReadEvidence: (
    payload: DualPathReadEvidencePayload,
    options?: { signal?: AbortSignal },
  ) => Promise<DualPathReadEvidenceResponse>
  resolveSessionId?: (options?: McpExecutionOptions) => string | undefined
}

const dualPathReadEvidenceJsonSchema: JSONSchema7 = {
  type: 'object',
  additionalProperties: false,
  required: ['evidenceId'],
  properties: {
    evidenceId: {
      type: 'string',
      minLength: 1,
      description: 'Evidence vault identifier (e.g. "ev-1") from the compacted task summary.',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      description: 'Optional character offset for paging long redacted evidence entries.',
    },
    maxChars: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of characters to return.',
    },
  },
}

function formatReadEvidenceSummary(summary: {
  ok: boolean
  entry?: DualPathReadEvidenceResponse['entry']
  error?: string
}): string {
  return JSON.stringify({
    ok: summary.ok,
    entry: summary.entry ?? null,
    error: summary.error ?? null,
  })
}

export function createDualPathReadEvidenceTool(deps: DualPathReadEvidenceToolDeps): McpRuntimeTool {
  return tool({
    name: DUAL_PATH_READ_EVIDENCE_TOOL_NAME,
    description: 'Read a redacted evidence vault entry by evidenceId for the current chat session. Never pass sessionId.',
    inputSchema: dualPathReadEvidenceJsonSchema,
    strict: false,
    execute: async (input: unknown, options?: McpExecutionOptions) => {
      const signal = resolveAbortSignal(options)
      if (signal?.aborted) {
        return formatReadEvidenceSummary({
          ok: false,
          error: errorMessageFrom(signal.reason) ?? 'Evidence read aborted before dispatch.',
        })
      }

      const sessionId = options?.attribution?.sessionId ?? deps.resolveSessionId?.(options)
      if (!sessionId) {
        if (options)
          reportDecisionEvidence(options, { blocker: 'read_evidence_missing_session' })
        return formatReadEvidenceSummary({
          ok: false,
          error: 'No trusted session ID is available for dual_path_read_evidence.',
        })
      }

      const parsed = v.safeParse(dualPathReadEvidenceArgsSchema, input)
      if (!parsed.success) {
        const message = parsed.issues.map(issue => issue.message).join('; ') || 'Invalid dual_path_read_evidence arguments.'
        if (options)
          reportDecisionEvidence(options, { blocker: 'read_evidence_invalid_args' })
        return formatReadEvidenceSummary({
          ok: false,
          error: message,
        })
      }

      const payload: DualPathReadEvidencePayload = {
        sessionId,
        evidenceId: parsed.output.evidenceId,
        ...(parsed.output.offset !== undefined ? { offset: parsed.output.offset } : {}),
        ...(parsed.output.maxChars !== undefined ? { maxChars: parsed.output.maxChars } : {}),
      }

      try {
        const response = await deps.invokeReadEvidence(payload, { signal })
        if (options) {
          if (response.ok && response.entry) {
            reportDecisionEvidence(options, {
              digest: `evidence:${response.entry.evidenceId}:${parsed.output.offset ?? 0}:${response.entry.redactedContent.length}`,
            })
          }
          else {
            reportDecisionEvidence(options, {
              blocker: `read_evidence_not_found:${parsed.output.evidenceId}`,
            })
          }
        }
        return formatReadEvidenceSummary({
          ok: response.ok,
          entry: response.entry,
          error: response.error,
        })
      }
      catch (error) {
        if (options)
          reportDecisionEvidence(options, { blocker: 'read_evidence_ipc_error' })
        return formatReadEvidenceSummary({
          ok: false,
          error: errorMessageFrom(error) ?? 'Dual-path evidence read invocation failed.',
        })
      }
    },
  })
}

export const dualPathLibraryLookupArgsSchema = v.object({
  query: v.optional(v.string()),
  lane: v.optional(v.picklist(['terminal', 'desktop', 'general', 'all'])),
  cardId: v.optional(v.pipe(v.string(), v.minLength(1))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5))),
})

export type DualPathLibraryLookupArgs = v.InferOutput<typeof dualPathLibraryLookupArgsSchema>

export interface DualPathLibraryLookupToolDeps {
  invokeLookup: (
    payload: DualPathLibraryLookupPayload,
    options?: { signal?: AbortSignal },
  ) => Promise<DualPathLibraryLookupResponse>
}

const dualPathLibraryLookupJsonSchema: JSONSchema7 = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      description: 'Keywords or error text to search in the operational pitfall library. Omit to list table of contents.',
    },
    lane: {
      type: 'string',
      enum: ['terminal', 'desktop', 'general', 'all'],
      description: 'Optional shelf filter.',
    },
    cardId: {
      type: 'string',
      minLength: 1,
      description: 'Optional exact library card ID to fetch directly.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 5,
      description: 'Maximum number of matching cards to return (1-5).',
    },
  },
}

function formatLibraryLookupSummary(summary: {
  ok: boolean
  mode?: DualPathLibraryLookupResponse['mode']
  cards?: DualPathLibraryLookupResponse['cards']
  toc?: DualPathLibraryLookupResponse['toc']
  userLibraryDir?: string
  error?: string
}): string {
  return JSON.stringify({
    ok: summary.ok,
    mode: summary.mode ?? 'search',
    cards: summary.cards ?? [],
    ...(summary.toc ? { toc: summary.toc } : {}),
    ...(summary.userLibraryDir ? { userLibraryDir: summary.userLibraryDir } : {}),
    error: summary.error ?? null,
  })
}

export function createDualPathLibraryLookupTool(deps: DualPathLibraryLookupToolDeps): McpRuntimeTool {
  return tool({
    name: DUAL_PATH_LIBRARY_LOOKUP_TOOL_NAME,
    description: 'Search the read-only operational reference library for recommended terminal/desktop practices, anti-patterns, and why.',
    inputSchema: dualPathLibraryLookupJsonSchema,
    strict: false,
    execute: async (input: unknown, options?: McpExecutionOptions) => {
      const signal = resolveAbortSignal(options)
      if (signal?.aborted) {
        return formatLibraryLookupSummary({
          ok: false,
          error: errorMessageFrom(signal.reason) ?? 'Library lookup aborted before dispatch.',
        })
      }

      const parsed = v.safeParse(dualPathLibraryLookupArgsSchema, input ?? {})
      if (!parsed.success) {
        const message = parsed.issues.map(issue => issue.message).join('; ') || 'Invalid dual_path_library_lookup arguments.'
        if (options)
          reportDecisionEvidence(options, { blocker: 'library_lookup_invalid_args' })
        return formatLibraryLookupSummary({
          ok: false,
          error: message,
        })
      }

      const payload: DualPathLibraryLookupPayload = {
        ...(parsed.output.query !== undefined ? { query: parsed.output.query } : {}),
        ...(parsed.output.lane !== undefined ? { lane: parsed.output.lane } : {}),
        ...(parsed.output.cardId !== undefined ? { cardId: parsed.output.cardId } : {}),
        ...(parsed.output.limit !== undefined ? { limit: parsed.output.limit } : {}),
      }

      try {
        const response = await deps.invokeLookup(payload, { signal })
        if (options) {
          if (response.ok) {
            const cardIds = (response.cards ?? []).map(c => c.id).join(',')
            reportDecisionEvidence(options, {
              digest: `library:${response.mode ?? 'search'}:${cardIds || (response.toc?.length ?? 0)}`,
            })
          }
          else {
            reportDecisionEvidence(options, { blocker: 'library_lookup_failed' })
          }
        }
        return formatLibraryLookupSummary({
          ok: response.ok,
          mode: response.mode,
          cards: response.cards,
          toc: response.toc,
          userLibraryDir: response.userLibraryDir,
          error: response.error,
        })
      }
      catch (error) {
        if (options)
          reportDecisionEvidence(options, { blocker: 'library_lookup_ipc_error' })
        return formatLibraryLookupSummary({
          ok: false,
          error: errorMessageFrom(error) ?? 'Dual-path library lookup invocation failed.',
        })
      }
    },
  })
}

export const dualPathProjectActivateArgsSchema = v.object({
  projectId: v.optional(v.pipe(v.string(), v.minLength(1))),
  query: v.optional(v.string()),
  archiveSection: v.optional(v.pipe(v.string(), v.minLength(1))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(5))),
})

export type DualPathProjectActivateArgs = v.InferOutput<typeof dualPathProjectActivateArgsSchema>

export interface DualPathProjectActivateToolDeps {
  invokeActivate: (
    payload: DualPathProjectActivatePayload,
    options?: { signal?: AbortSignal },
  ) => Promise<DualPathProjectActivateResponse>
}

const dualPathProjectActivateJsonSchema: JSONSchema7 = {
  type: 'object',
  additionalProperties: false,
  properties: {
    projectId: {
      type: 'string',
      minLength: 1,
      description: 'Exact project shard ID from the Skill index to activate its core summary.',
    },
    query: {
      type: 'string',
      description: 'Keywords to search across project shards when the exact projectId is unknown.',
    },
    archiveSection: {
      type: 'string',
      minLength: 1,
      description: 'Optional archive section ID (e.g. archive-1) to expand historical details for projectId.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 5,
      description: 'Maximum number of matching project shards to return for query search (1-5).',
    },
  },
}

function formatProjectActivateSummary(summary: DualPathProjectActivateResponse): string {
  return JSON.stringify({
    ok: summary.ok,
    mode: summary.mode,
    ...(summary.projects ? { projects: summary.projects } : {}),
    ...(summary.detail ? { detail: summary.detail } : {}),
    ...(summary.matches ? { matches: summary.matches } : {}),
    error: summary.error ?? null,
  })
}

export function createDualPathProjectActivateTool(deps: DualPathProjectActivateToolDeps): McpRuntimeTool {
  return tool({
    name: DUAL_PATH_PROJECT_ACTIVATE_TOOL_NAME,
    description: 'Activate a compacted project dossier (core summary, coupling contracts, or archive section) listed in the Skill index.',
    inputSchema: dualPathProjectActivateJsonSchema,
    strict: false,
    execute: async (input: unknown, options?: McpExecutionOptions) => {
      const signal = resolveAbortSignal(options)
      if (signal?.aborted) {
        return formatProjectActivateSummary({
          ok: false,
          mode: 'index',
          error: errorMessageFrom(signal.reason) ?? 'Project activation aborted before dispatch.',
        })
      }

      const parsed = v.safeParse(dualPathProjectActivateArgsSchema, input ?? {})
      if (!parsed.success) {
        const message = parsed.issues.map(issue => issue.message).join('; ') || 'Invalid dual_path_project_activate arguments.'
        if (options)
          reportDecisionEvidence(options, { blocker: 'project_activate_invalid_args' })
        return formatProjectActivateSummary({
          ok: false,
          mode: 'index',
          error: message,
        })
      }

      const payload: DualPathProjectActivatePayload = {
        ...(parsed.output.projectId !== undefined ? { projectId: parsed.output.projectId } : {}),
        ...(parsed.output.query !== undefined ? { query: parsed.output.query } : {}),
        ...(parsed.output.archiveSection !== undefined ? { archiveSection: parsed.output.archiveSection } : {}),
        ...(parsed.output.limit !== undefined ? { limit: parsed.output.limit } : {}),
      }

      try {
        const response = await deps.invokeActivate(payload, { signal })
        if (options) {
          if (response.ok) {
            const ref = response.detail?.id
              ?? (response.matches ?? []).map(m => m.id).join(',')
              ?? String(response.projects?.length ?? 0)
            reportDecisionEvidence(options, {
              digest: `project:${response.mode}:${ref}`,
            })
          }
          else {
            reportDecisionEvidence(options, { blocker: 'project_activate_failed' })
          }
        }
        return formatProjectActivateSummary(response)
      }
      catch (error) {
        if (options)
          reportDecisionEvidence(options, { blocker: 'project_activate_ipc_error' })
        return formatProjectActivateSummary({
          ok: false,
          mode: 'index',
          error: errorMessageFrom(error) ?? 'Dual-path project activation invocation failed.',
        })
      }
    },
  })
}
