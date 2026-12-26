import type { ContextBudgetLimits, ContextTokenSource, Message } from '@proj-airi/core-agent'

import type { ContextMessage } from '../../types/chat'
import type { SerializedProjectionBreakdown } from './context-projection'

import { resolveContextBudgetLimits } from '@proj-airi/core-agent'
import { defineStore } from 'pinia'
import { ref } from 'vue'

import { formatContextPromptText } from '../chat/context-prompt'
import { classifySerializedProjection, positiveTokenCount } from './context-projection'

export type {
  ContextProjectionGroup,
  ContextProjectionGroupKind,
  ContextProjectionSectionKind,
  SerializedProjectionBreakdown,
} from './context-projection'
export { contextWindowFill, describeContextTokenReadings, groupProjectionSections, reportedWindowUsage } from './context-projection'

/** Model metadata captured with one provider projection. Token fields come from the catalog, not from bytes. */
export interface PromptProjectionRequest {
  model: string
  providerId?: string
  /** The base URL of the request. The provider can point to another one later. */
  endpoint?: string
  /** Present only when the model catalog reported a positive context window. */
  contextWindowTokens?: number
  modelMaxOutputTokens?: number
  requestedOutputTokens?: number
  /** Compaction scheduling threshold. `softLimitBytes` is a serialized-byte estimate, not occupancy. */
  budgetLimits: ContextBudgetLimits
}

/**
 * Token counts the provider reported for the latest completed request.
 * Estimated or missing usage is never stored here.
 */
export interface ReportedPromptUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  source: 'reported'
  capturedAt: number
}

/** Input-token measurement for the projected request that was sent. */
export interface MeasuredPromptUsage {
  inputTokens: number
  outputReserveTokens: number
  contextWindowTokens: number
  source: ContextTokenSource
  model: string
  providerId: string
  /** Local estimate of the same payload when its content can be estimated. */
  estimateTokens?: number
  capturedAt: number
}

/** Reported input tokens minus the measured input tokens for the same projection. */
export interface PromptUsageComparison {
  measuredInputTokens: number
  reportedInputTokens: number
  deltaTokens: number
  measuredSource: ContextTokenSource
}

/** Optional metadata passed with the provider messages for the active request. */
export interface ProviderProjectionCapture {
  model: string
  providerId?: string
  endpoint?: string
  contextWindowTokens?: number
  modelMaxOutputTokens?: number
  requestedOutputTokens?: number
  budgetLimits?: ContextBudgetLimits
  /** The object measured for this request. Falls back to the display messages when omitted. */
  serializedProjection?: unknown
  measuredUsage?: Omit<MeasuredPromptUsage, 'capturedAt'>
}

/** The part of a request that its reply does not keep. The reply keeps the model and the reported usage. */
export interface RequestComposition {
  /** UTF-8 breakdown of the serialized projection. This is not a token count. */
  breakdown: SerializedProjectionBreakdown
  measuredUsage?: MeasuredPromptUsage
}

export interface PromptProjectionSnapshot extends Partial<RequestComposition> {
  capturedAt: number
  sessionId: string
  message: string
  contexts: Record<string, ContextMessage[]>
  promptText: string
  promptMessage?: Message
  composedMessage?: Message[]
  /** True after a provider request projection replaces the display composition. */
  providerCaptured?: boolean
  request?: PromptProjectionRequest
  reportedUsage?: ReportedPromptUsage
  /** Present after the provider reports usage for this measured projection. */
  usageComparison?: PromptUsageComparison
}

function projectionRequest(details: ProviderProjectionCapture): PromptProjectionRequest {
  const contextWindowTokens = positiveTokenCount(details.contextWindowTokens)
    ?? (details.budgetLimits?.source === 'provider-model-metadata'
      ? positiveTokenCount(details.budgetLimits.contextWindowTokens)
      : undefined)
  const modelMaxOutputTokens = positiveTokenCount(details.modelMaxOutputTokens)
  const requestedOutputTokens = positiveTokenCount(details.requestedOutputTokens)

  return {
    model: details.model,
    providerId: details.providerId,
    endpoint: details.endpoint,
    contextWindowTokens,
    modelMaxOutputTokens,
    requestedOutputTokens,
    budgetLimits: details.budgetLimits ?? resolveContextBudgetLimits({
      contextWindowTokens,
      modelMaxOutputTokens,
      requestedOutputTokens,
    }),
  }
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value)
  }
  catch {
    return JSON.parse(JSON.stringify(value)) as T
  }
}

/**
 * Latest provider projection for the active chat request.
 *
 * Chat `send` runs in the speech-player window. The floating chat and the dedicated
 * chat window are followers, so this store is replicated across windows.
 */
export const useContextPromptProjectionStore = defineStore('devtools:context-prompt-projection', () => {
  const lastPromptProjection = ref<PromptProjectionSnapshot>()

  function capturePromptProjection(payload: {
    sessionId: string
    message: string
    contexts: Record<string, ContextMessage[]>
    promptMessage?: Message | null
    composedMessage?: Message[]
  }) {
    lastPromptProjection.value = {
      capturedAt: Date.now(),
      sessionId: payload.sessionId,
      message: payload.message,
      contexts: cloneValue(payload.contexts),
      promptText: formatContextPromptText(payload.contexts),
      promptMessage: payload.promptMessage ? cloneValue(payload.promptMessage) : undefined,
      composedMessage: payload.composedMessage ? cloneValue(payload.composedMessage) : undefined,
      providerCaptured: false,
    }
  }

  /**
   * Shows the request in the live projection, unless a request of another chat started in the meantime.
   * The composition returns in both cases, so each chat can keep its own.
   */
  function captureProviderPromptProjection(sessionId: string, composedMessage: Message[], details?: ProviderProjectionCapture): RequestComposition {
    const composition: RequestComposition = {
      breakdown: classifySerializedProjection(details?.serializedProjection ?? composedMessage),
      measuredUsage: details?.measuredUsage
        ? { ...details.measuredUsage, capturedAt: Date.now() }
        : undefined,
    }
    if (lastPromptProjection.value?.sessionId !== sessionId)
      return composition

    lastPromptProjection.value = {
      ...lastPromptProjection.value,
      ...composition,
      capturedAt: Date.now(),
      composedMessage: cloneValue(composedMessage),
      providerCaptured: true,
      request: details ? projectionRequest(details) : lastPromptProjection.value.request,
      // The previous request's reported tokens do not describe this projection.
      reportedUsage: undefined,
      usageComparison: undefined,
    }
    return composition
  }

  /**
   * Records provider-reported tokens for the latest captured projection.
   * Estimated usage and usage for another session are ignored.
   */
  function recordReportedUsage(sessionId: string, usage: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    source: 'reported' | 'estimated' | 'unavailable'
  }) {
    if (usage.source !== 'reported')
      return
    if (lastPromptProjection.value?.sessionId !== sessionId || !lastPromptProjection.value.providerCaptured)
      return

    const measured = lastPromptProjection.value.measuredUsage
    const reportedInputTokens = usage.inputTokens
    lastPromptProjection.value = {
      ...lastPromptProjection.value,
      reportedUsage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        source: 'reported',
        capturedAt: Date.now(),
      },
      usageComparison: measured && measured.source !== 'unavailable' && reportedInputTokens !== undefined
        ? {
            measuredInputTokens: measured.inputTokens,
            reportedInputTokens,
            deltaTokens: reportedInputTokens - measured.inputTokens,
            measuredSource: measured.source,
          }
        : undefined,
    }
  }

  return {
    lastPromptProjection,
    capturePromptProjection,
    captureProviderPromptProjection,
    recordReportedUsage,
  }
}, {
  synced: {
    state: true,
  },
})
