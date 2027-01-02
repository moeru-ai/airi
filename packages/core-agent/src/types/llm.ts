import type { GenerationProvider, GenerationRequest } from '@proj-airi/provider-inference'
import type { Tool, ToolChoice } from '@xsai/text'

import type { ContextBudget, ContextBudgetLimits } from '../messages/context-budget'
import type { AssistantTurn, Conversation } from '../messages/types'
import type { CommonContentPart, CompletionToolCall } from './chat'

/** Describes whether generation usage came from the provider or a local fallback. */
export type LlmUsageSource = 'reported' | 'estimated' | 'unavailable'

/** Only the task owner supplies the final report and verifies the remaining work. */
export type CompletionCheck
  = | { status: 'verified' | 'blocked', text: string, replaceText?: boolean }
    | { status: 'incomplete', remaining: number, text: string }
    | { status: 'pass', text?: string }

/** Read-only context passed to an escalation hook when a turn stalls and enters replanning. */
export interface ReplanEscalationContext {
  completedSteps: number
  lastProgress: number
  blockers: string[]
}

/** Provider-safe token usage emitted after one complete streamed generation. */
export interface LlmUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  source: LlmUsageSource
}

export type StreamEvent
  = | { type: 'text-delta', text: string }
    | { type: 'reasoning-delta', text: string }
    | { type: 'finish' }
    /** The model starts to write a tool call. Its arguments arrive with `tool-call`, when the call is complete. */
    | { type: 'tool-call-start', toolCallId: string, toolName: string }
    | ({ type: 'tool-call' } & CompletionToolCall)
    | { type: 'tool-error', toolCallId: string, result?: string | CommonContentPart[], isError: true }
    | { type: 'tool-result', toolCallId: string, result?: string | CommonContentPart[] }
    | { type: 'step-checkpoint', decision: 'continue' | 'replan', completedSteps: number, lastProgress: number }
    | { type: 'step-limit', maxSteps: number, completedSteps: number, reason?: 'stalled' }
    | { type: 'citations', citations: import('../messages/types').Citation[] }
    | { type: 'search', id: string, status: 'in_progress' | 'searching' | 'completed' | 'failed' }
    | { type: 'error', error: unknown }

/** Options shared by generation adapters. SDK payloads stay inside each adapter. */
export interface StreamOptions {
  /**
   * Maximum model decision steps in one generated turn.
   * Each step can contain any number of tool calls.
   * The runtime settles every call in the final step before it stores a checkpoint.
   * When omitted, the runtime checks progress every 30 steps without a fixed total.
   */
  maxSteps?: number
  /** Read task evidence after tools settle and on a final answer. Only incomplete tasks can continue. */
  checkCompletion?: () => Promise<CompletionCheck>
  /** Controls whether `checkCompletion` replaces streamed output (`'strict'`, default) or advises without suppressing it (`'advisory'`). */
  completionCheckMode?: 'strict' | 'advisory'
  /** Optional read-only escalation callback invoked at most once per stall when entering a replan. */
  onReplanNeeded?: (ctx: ReplanEscalationContext) => Promise<string | undefined>
  /**
   * Receives the conversation that a model request carries, after the host prepared it, before the request goes out.
   * It runs for every model request of a send, so the host reads which results of tools the model sees now.
   */
  readRequest?: (conversation: Conversation) => void
  /**
   * Adapts the conversation to the provider request that the runtime resolved.
   *
   * It runs before every provider request, including tool continuations, after `resolveStep`.
   * Completed rounds remain in the source even when a preceding request used a shorter projection.
   * It returns a request copy. The caller's conversation and stored history stay unchanged.
   */
  prepareConversation?: (conversation: Conversation, target: {
    /** Model of the resolved request. */
    model: string
    /** Provider registry identity of the resolved request. */
    providerId?: string
    request: GenerationRequest
    /** Native continuation scope, isolated by provider, endpoint, model and session. */
    scope: string
    /** Context window reported by the resolved model catalog, when available. */
    contextWindowTokens?: number
    /** Model output cap reported by the resolved model catalog, when available. */
    modelMaxOutputTokens?: number
    /** Output cap sent with this request, when that cap is a number. */
    requestedOutputTokens?: number
    /** Request-specific text budget; inline image bytes remain a separate measurement. */
    contextBudgetLimits?: ContextBudgetLimits
    /** UTF-8 bytes of the projected context and current tool schemas. This is not a token count. */
    measureContextBytes: (conversation: Conversation) => number
    /** Separates text and inline media bytes when the resolved model accepts vision input. */
    measureContextBudget?: (conversation: Conversation) => ContextBudget
    /**
     * The value `measureContextBudget` measures for this request, including tool schemas.
     * Inspectors classify this object. It is not a token count.
     */
    readProjectedRequest?: (conversation: Conversation) => unknown
    /** True only when the resolved model accepts image content in this request. */
    supportsVisionInput?: boolean
  }) => Promise<Conversation>
  /** Enter an ordinary turn's local executor and return its settlement callback. */
  onLocalToolStart?: () => () => void
  /** Per-request host guard for task-scoped stateless dispatch, including continuations and retries. */
  contextDispatch?: {
    scope: string
    routeTag?: string
    assertCurrent: () => void
    /** Reports actual SDK tool exposure, not whether a tool executed or whether an effect settled. */
    onDispatch?: (toolsAvailable: boolean) => void
    /** Enter a local executor. The optional release callback runs after it settles, even on cancellation. */
    onEffectPossible?: () => void | (() => void)
  }
  /** Reads the pinned character's current settings before each model request. */
  resolveStep?: () => Promise<{
    model: string
    chatProvider: GenerationProvider
    providerId: string
    systemPrompt: string
    /** Replaces request header overrides for this provider. */
    headers?: Record<string, string>
    temperature?: number
    topP?: number
    /**
     * Overrides the caller's per-request output token cap.
     * @default undefined - use the caller's cap.
     */
    maxTokens?: number
    /** Context window reported for this resolved model, when available. */
    contextWindowTokens?: number
    /** Model output cap reported for this resolved model, when available. */
    modelMaxOutputTokens?: number
    /** True only when this resolved model explicitly declares image input. */
    supportsVisionInput?: boolean
    tools?: Tool[]
  }>
  /** Internal turn identity reused after a protocol change. */
  generationTurnId?: string
  /** Internal number of rounds completed before a protocol change. */
  generationRoundOffset?: number
  /** Provider registry identity used to isolate native continuation data. */
  providerId?: string
  /** Media capabilities captured with the request's provider and model selection. */
  supportsAudioInput?: boolean
  supportsVisionInput?: boolean
  /** Called once with this turn only, after every tool step has settled. */
  onGeneratedTurn?: (turn: AssistantTurn) => void | Promise<void>
  abortSignal?: AbortSignal
  headers?: Record<string, string>
  onStreamEvent?: (event: StreamEvent) => void | Promise<void>
  /** Called once after the full stream, including tool rounds, has settled. */
  onUsage?: (usage: LlmUsage) => void | Promise<void>
  /** Internal correlation kept out of the provider request body. */
  requestCorrelation?: {
    conversationId: string
    turnId: string
    runId?: string
  }
  /**
   * The temperature parameter controls the randomness of the model's output.
   * A lower value results in more deterministic and focused output, while a
   * higher value increases creativity and diversity.
   */
  temperature?: number
  /**
   * The top_p parameter controls nucleus sampling. A value of 0.1 means only
   * the tokens comprising the top 10% probability mass are considered.
   */
  topP?: number
  /**
   * Provider-enforced output token cap for each model request, including tool continuations.
   * This is not a total turn budget. Providers define how reasoning tokens count.
   * @default undefined - use the provider's default limit.
   */
  maxTokens?: number
  /** Context window reported for the initial model, when available. */
  contextWindowTokens?: number
  /** Model output cap reported for the initial model, when available. */
  modelMaxOutputTokens?: number
  toolsCompatibility?: Map<string, boolean>
  supportsTools?: boolean
  waitForTools?: boolean
  /**
   * The tool choice of the first model request. Later requests of the tool loop let the model choose, so a forced
   * tool call does not repeat and the model can answer.
   */
  toolChoice?: ToolChoice
  tools?: Tool[] | (() => Promise<Tool[] | undefined>)
  /**
   * Lets the provider add its own tools, for example the web search of OpenAI Responses that its settings turn on.
   * A task beside the chat sets it to `false`, so its request carries only the tools that it passes.
   * @default true
   */
  providerTools?: boolean
  /**
   * Per-model runtime cache of whether the provider accepts content-part arrays
   * (e.g. `[{type:'text',...},{type:'image_url',...}]`) for `messages[].content`.
   *
   * Some OpenAI-compatible providers (notably Rust/serde-strict gateways) only
   * deserialize `content` as a plain string and reject arrays with HTTP 400
   * `Failed to deserialize the JSON body into the target type: messages[N]:
   * invalid type: sequence, expected a string`. When a stream surfaces such an
   * error we set the entry to `false` for the model key and force-flatten on
   * the next attempt.
   *
   * Mirrors {@link toolsCompatibility} for the tool-calling capability.
   *
   * See: https://github.com/moeru-ai/airi/issues/1500
   */
  contentArrayCompatibility?: Map<string, boolean>
  supportsContentArray?: boolean
  /**
   * Media adapters project the current conversation, including completed tools, into text before a string-only request.
   * Durable history remains unchanged.
   */
  prepareStringContent?: (conversation: Conversation) => Promise<Conversation>
}

export type BuiltinToolsResolver = (model: string, chatProvider: GenerationProvider) => Promise<Tool[]>

export interface StreamFromOptions {
  model: string
  chatProvider: GenerationProvider
  conversation: Conversation
  options?: StreamOptions
  builtinToolsResolver?: BuiltinToolsResolver
}
