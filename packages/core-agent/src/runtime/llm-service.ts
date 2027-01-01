import type { Usage } from '@xsai/text'

import type { AssistantTurn, GenerationRound } from '../messages/types'
import type { CompletionCheck, StreamEvent, StreamFromOptions, StreamOptions } from '../types/llm'

import { HttpError, XSAIError } from '@xsai/shared'

import { streamChatCompletions } from './chat-completions'
import { DecisionBudget, DecisionStop } from './decision-budget'
import { NetworkFailure } from './failure'
import { createContinuationScope, supportsContentArray, supportsTools } from './request-context'
import { RequestSwitch } from './request-switch'
import { streamResponses } from './responses'
import { streamTextProtocol } from './text-stream'

export { modelKey } from './request-context'

/**
 * Automatic retry for provider requests that fail with a temporary HTTP status
 * before any stream event reaches the consumer.
 */
const transientRetry = {
  /** Wait before each retry when the provider sends no usable `Retry-After`; its length caps the retry count. */
  backoffMs: [3_000, 6_000, 12_000],
  /** Longest server-requested `Retry-After` to wait silently; a longer one fails the turn so the user decides. */
  maxRetryAfterMs: 30_000,
}

/** Returns the wait before the next attempt, or `undefined` when the failure is permanent or retries are spent. */
function transientRetryDelayMs(error: unknown, attempt: number): number | undefined {
  if (attempt >= transientRetry.backoffMs.length || !HttpError.isInstance(error))
    return undefined
  // Timeout, rate limit, and server-side failures can succeed later. Other
  // 4xx statuses (auth, validation, unknown model) fail the same way again.
  if (error.status !== 408 && error.status !== 429 && error.status < 500)
    return undefined

  // NOTICE:
  // Browsers hide `Retry-After` from cross-origin responses unless the provider
  // lists it in `Access-Control-Expose-Headers`, so the backoff is the common path.
  const retryAfter = error.headers.get('retry-after')
  if (!retryAfter)
    return transientRetry.backoffMs[attempt]
  // `Retry-After` is either delay seconds or an HTTP date.
  const seconds = Number(retryAfter)
  const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now()
  if (Number.isNaN(delayMs))
    return transientRetry.backoffMs[attempt]
  return delayMs <= transientRetry.maxRetryAfterMs ? Math.max(delayMs, 0) : undefined
}

function waitBeforeRetry(delayMs: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    function onAbort() {
      clearTimeout(timer)
      reject(signal?.reason)
    }
  })
}

const PRETENDED_TERMINAL_PATTERNS: RegExp[] = [
  /\bterminal_exec\s*\{/i,
  /(?:i\s+)?(?:have\s+|'ve\s+)?(?:already\s+)?(?:just\s+)?(?:executed|ran|run|called|invoked)[^\n.]{0,28}(?:terminal_exec|Get-ChildItem|Get-Location|terminal command)/i,
  /\bi\s+(?:already\s+)?(?:checked|inspected|scanned|reviewed|listed)\s+the\s+current\s+directory/i,
  /(?:terminal|shell|powershell)\s*(?:scan|scanned|check|checked|list|listed|listing)\w*[^\n.]{0,24}\s*(?:current directory|files?|nothing|as follows)/i,
  /(?:the\s+)?(?:current\s+)?(?:directory|folder)\s+(?:contains|has)\s+the\s+following\s+(?:contents?|files?)\s*:/i,
  /(?:the\s+)?(?:current|working)\s+directory\s+(?:is\s+empty|(?:contains|has)\s+no\s+(?:files?|items?|entries?))/i,
]
const PRETENDED_OBSERVE_PATTERNS: RegExp[] = [
  /\bcomputer_observe\s*\{/i,
  /(?:i\s+)?(?:have\s+|'ve\s+)?(?:already\s+)?(?:just\s+)?(?:executed|ran|run|called|invoked)[^\n.]{0,24}computer_observe/i,
]

function matchesToolName(toolName: string, target: string): boolean {
  return toolName === target || toolName.endsWith(`::${target}`) || toolName.endsWith(`_${target}`)
}

export function detectPretendedToolClaim(
  text: string,
  executedTools: ReadonlySet<string>,
  hasAvailableTool: (name: string) => boolean,
): { tool: 'terminal_exec' | 'computer_observe', nudge: string } | undefined {
  const trimmed = text.trim()
  if (!trimmed)
    return undefined
  const didRun = (target: string) => [...executedTools].some(name => matchesToolName(name, target))
  if (hasAvailableTool('terminal_exec') && !didRun('terminal_exec') && PRETENDED_TERMINAL_PATTERNS.some(re => re.test(trimmed))) {
    return {
      tool: 'terminal_exec',
      nudge: 'Verification rejected: your previous reply claimed terminal/directory results or wrote terminal_exec as plain text without actually calling the terminal_exec tool. Do NOT fabricate files or write tool JSON in text. Emit a real terminal_exec tool call now (for Ask-mode read-only listing use {"command":"Get-ChildItem"} with no path args) or honestly state you did not run it.',
    }
  }
  if (hasAvailableTool('computer_observe') && !didRun('computer_observe') && PRETENDED_OBSERVE_PATTERNS.some(re => re.test(trimmed))) {
    return {
      tool: 'computer_observe',
      nudge: 'Verification rejected: your previous reply wrote computer_observe as plain text or claimed it ran without calling the computer_observe tool. Emit a real computer_observe tool call now (use {"includeScreenshot":false,"deltaOnly":true,"maxTargets":12} for text-only observation) or honestly state you did not run it.',
    }
  }
  return undefined
}

async function resolveTools(options?: StreamOptions) {
  const tools = typeof options?.tools === 'function'
    ? await options.tools()
    : options?.tools
  return tools ?? []
}

function wrapProviderError(error: unknown): unknown {
  if (error instanceof TypeError)
    return new NetworkFailure(error)
  if (XSAIError.isInstance(error) && error.code === 'network-error')
    return new NetworkFailure(error)
  return error
}

/** Runs the selected protocol adapter and waits for its generated turn and event consumers. */
async function streamOnce({
  model,
  chatProvider,
  conversation,
  options,
  builtinToolsResolver,
}: StreamFromOptions, budget: DecisionBudget) {
  const initialStep = await options?.resolveStep?.()
  const currentModel = initialStep?.model ?? model
  const currentProvider = initialStep?.chatProvider ?? chatProvider
  // Resolve before async tool loading so all decisions use this request's configuration.
  const request = currentProvider.generation(currentModel)
  if (options?.contextDispatch && request.protocol === 'responses' && request.webSearch)
    throw new Error('Task-scoped Responses cannot resume provider-managed tools')
  const supportedTools = supportsTools(currentModel, request, options)
  const contentArraySupported = supportsContentArray(currentModel, request, options)
  if (request.protocol === 'chat-completions' && !contentArraySupported && options?.prepareStringContent)
    conversation = await options.prepareStringContent(conversation)
  options?.abortSignal?.throwIfAborted()
  const builtinTools = supportedTools && !initialStep
    ? await (builtinToolsResolver?.(model, chatProvider) ?? Promise.resolve([]))
    : []
  const customTools = supportedTools
    ? initialStep ? initialStep.tools ?? [] : await resolveTools(options)
    : []
  const mergedTools = supportedTools ? [...builtinTools, ...customTools] : []
  const tools = mergedTools.length > 0 ? mergedTools : undefined

  const scope = createContinuationScope(request.config, { ...options, providerId: initialStep?.providerId ?? options?.providerId })

  const onEvent = async (event: StreamEvent) => {
    await options?.onStreamEvent?.(event)
  }
  const streamResult = request.protocol === 'responses'
    ? streamResponses({
        budget,
        request,
        webSearch: supportedTools && options?.providerTools !== false && request.webSearch,
        conversation,
        scope,
        options,
        tools,
        initialStep,
        onEvent,
      })
    : request.protocol === 'chat-completions'
      ? streamChatCompletions({
          budget,
          request,
          conversation,
          scope,
          options,
          tools,
          initialStep,
          supportsContentArray: contentArraySupported,
          onEvent,
        })
      : streamTextProtocol({ budget, request, conversation, scope, options, tools, initialStep, supportsContentArray: true, onEvent })

  const reader = streamResult.stream.getReader()
  try {
    while (true) {
      let next: ReadableStreamReadResult<import('@xsai/text').TextEvent>
      try {
        next = await reader.read()
      }
      catch (error) {
        throw wrapProviderError(error)
      }
      if (next.done)
        break

      const event = next.value
      if (event.type === 'step.end') {
        if (event.status === 'failed') {
          const mapped = streamResult.mapEvent(event)
          if (mapped)
            await options?.onStreamEvent?.(mapped)
          throw wrapProviderError(event.error)
        }
        streamResult.recordStepEnd(event)
      }
      else if (event.type === 'content.end' && event.content.type === 'tool-result') {
        streamResult.recordToolResult(event.content)
      }

      const mapped = streamResult.mapEvent(event)
      if (mapped)
        await options?.onStreamEvent?.(mapped)
    }
  }
  catch (error) {
    await reader.cancel(error).catch(() => undefined)
    throw error
  }
  finally {
    reader.releaseLock()
  }

  const { generatedTurn, totalUsage } = streamResult.finalize()
  await options?.onStreamEvent?.({ type: 'finish' })
  if (options?.abortSignal?.aborted)
    throw options.abortSignal.reason
  await options?.onGeneratedTurn?.(generatedTurn)

  try {
    const usage: Usage | undefined = totalUsage
    const normalizedUsage = !usage
      || (usage.inputTokens == null && usage.outputTokens == null && usage.totalTokens == null)
      ? { source: 'unavailable' as const }
      : { ...usage, source: 'reported' as const }
    await options?.onUsage?.(normalizedUsage)
  }
  catch (error) {
    // Usage observers are telemetry-only and must not turn a completed
    // provider response into a failed user message.
    console.error('Stream usage callback error:', error)
  }
}

/**
 * Runs one request and repeats it while the provider reports temporary unavailability.
 *
 * Retrying is only safe while the consumer has seen no stream event. After the
 * first event, text may already be rendered or spoken and tools may already have
 * run, so a repeat would duplicate them; those failures surface for manual Retry.
 * Cancelling through `abortSignal` also ends a pending retry wait.
 */
async function streamWithTransientRetry(input: StreamFromOptions, budget: DecisionBudget) {
  for (let attempt = 0; ; attempt++) {
    let consumerNotified = false
    try {
      return await streamOnce({
        ...input,
        options: {
          ...input.options,
          onStreamEvent: (event) => {
            consumerNotified = true
            return input.options?.onStreamEvent?.(event)
          },
        },
      }, budget)
    }
    catch (error) {
      const delayMs = consumerNotified ? undefined : transientRetryDelayMs(error, attempt)
      if (delayMs == null)
        throw error
      console.warn(`[llm] Retrying provider request in ${delayMs}ms (retry ${attempt + 1}/${transientRetry.backoffMs.length}):`, error)
      await waitBeforeRetry(delayMs, input.options?.abortSignal)
    }
  }
}

function mergeGenerationUsage(rounds: GenerationRound[], last?: Parameters<NonNullable<StreamOptions['onUsage']>>[0]) {
  const partial = rounds.flatMap(round => round.modelCall?.usage ? [round.modelCall.usage] : [])
  if (partial.length === 0)
    return last

  return {
    inputTokens: partial.reduce((sum, usage) => sum + usage.inputTokens, last?.inputTokens ?? 0),
    outputTokens: partial.reduce((sum, usage) => sum + usage.outputTokens, last?.outputTokens ?? 0),
    totalTokens: partial.reduce((sum, usage) => sum + usage.totalTokens, last?.totalTokens ?? 0),
    source: 'reported' as const,
  }
}

function keepToolEvidence(turn: AssistantTurn) {
  for (const round of turn.rounds) {
    if (round.content.some(part => part.type !== 'tool') || !round.toolInvocations.length) {
      round.content = round.content.filter(part => part.type === 'tool')
      delete round.continuation
    }
  }
}

async function readCompletion(options: StreamOptions): Promise<CompletionCheck> {
  options.abortSignal?.throwIfAborted()
  const advisory = options.completionCheckMode === 'advisory'
  try {
    const check = await options.checkCompletion?.()
    options.abortSignal?.throwIfAborted()
    if (advisory && check?.status === 'pass')
      return check
    if (advisory && check?.status === 'verified' && check.replaceText === false)
      return check
    if (typeof check?.text === 'string' && check.text.trim() && (check.status === 'verified' || check.status === 'blocked'
      || (check.status === 'incomplete' && Number.isSafeInteger(check.remaining) && check.remaining > 0))) {
      return check
    }
  }
  catch {
    options.abortSignal?.throwIfAborted()
  }
  return { status: 'blocked', text: 'I could not read an independent verification result for this step, so I paused to stay on the safe side (completion is not yet confirmed). You can ask me to re-check the current state read-only, or tell me how you want to proceed.' }
}

async function reportCompletion(options: StreamOptions, turn: AssistantTurn, check: CompletionCheck) {
  const last = turn.rounds.at(-1)
  if (!last)
    throw new Error('Missing model decision for completion check')
  if (check.status === 'pass')
    return
  const advisory = options.completionCheckMode === 'advisory'
  turn.taskOutcome = check.status
  if (advisory && check.status === 'verified' && check.replaceText === false)
    return
  delete last.continuation
  last.content.push({ type: 'text', text: check.text })
  await options.onStreamEvent?.({ type: 'text-delta', text: check.text })
}

async function finishDecision(options: StreamOptions | undefined, reached: DecisionStop, previousRounds: GenerationRound[] = []) {
  options?.abortSignal?.throwIfAborted()
  const { stopReason } = reached
  const turn: AssistantTurn = {
    ...reached.partialTurn,
    rounds: [...previousRounds, ...reached.partialTurn.rounds],
    ...(stopReason && { stopReason }),
  }

  if (options?.checkCompletion) {
    const advisory = options.completionCheckMode === 'advisory'
    const check = reached.check ?? await readCompletion(options)
    if (!advisory || (check.status !== 'pass' && check.status !== 'blocked' && (check.status !== 'verified' || check.replaceText !== false)))
      keepToolEvidence(turn)
    await reportCompletion(options, turn, check)
  }
  await options?.onGeneratedTurn?.(turn)
  try {
    if (stopReason)
      await options?.onStreamEvent?.(stopReason)
  }
  catch (error) {
    console.error('Step-limit event callback error:', error)
  }
  try {
    await options?.onStreamEvent?.({ type: 'finish' })
  }
  catch (error) {
    console.error('Stream finish callback error:', error)
  }
  try {
    await options?.onUsage?.(mergeGenerationUsage(turn.rounds) ?? { source: 'unavailable' })
  }
  catch (error) {
    console.error('Stream usage callback error:', error)
  }
}

/** Keeps one assistant turn across xsAI tool loops when the next request changes provider scope. */
export async function streamFrom(requestInput: StreamFromOptions): Promise<void> {
  const maxSteps = requestInput.options?.maxSteps
  if (maxSteps !== undefined && (!Number.isSafeInteger(maxSteps) || maxSteps < 1))
    throw new RangeError('maxSteps must be a positive safe integer')

  const options = requestInput.options
  const advisory = options?.completionCheckMode === 'advisory'
  const budget = new DecisionBudget(
    maxSteps,
    options?.abortSignal,
    options?.checkCompletion ? () => readCompletion(options) : undefined,
    options?.onReplanNeeded,
  )
  if (!options?.resolveStep && !options?.checkCompletion) {
    try {
      await streamWithTransientRetry(requestInput, budget)
    }
    catch (error) {
      if (!(error instanceof DecisionStop))
        throw error
      await finishDecision(options, error)
    }
    return
  }

  const completedRounds: GenerationRound[] = []
  let pretendRetries = 0
  let turnId = options.requestCorrelation?.turnId
  let request = requestInput
  function resume(turn: AssistantTurn) {
    turnId = turn.id
    completedRounds.push(...turn.rounds)
    request = {
      ...request,
      conversation: { turns: [...requestInput.conversation.turns, { ...turn, rounds: [...completedRounds] }] },
    }
  }
  while (true) {
    let finalTurn: AssistantTurn | undefined
    let lastUsage: Parameters<NonNullable<StreamOptions['onUsage']>>[0] | undefined
    try {
      await streamWithTransientRetry({
        ...request,
        options: {
          ...request.options,
          generationTurnId: turnId,
          generationRoundOffset: completedRounds.length,
          onStreamEvent: (event) => {
            if (options.checkCompletion && !advisory && (event.type === 'text-delta' || event.type === 'reasoning-delta' || event.type === 'finish'))
              return
            return options.onStreamEvent?.(event)
          },
          onGeneratedTurn: (turn) => { finalTurn = turn },
          onUsage: (usage) => { lastUsage = usage },
        },
      }, budget)
      if (options.checkCompletion && finalTurn) {
        const last = finalTurn.rounds.at(-1)
        const refused = last?.content.some(part => part.type === 'refusal')
        if (!refused && last?.modelCall?.finishReason === 'stop' && last.toolInvocations.length === 0 && pretendRetries < 2) {
          const executedTools = new Set<string>()
          for (const round of [...completedRounds, ...finalTurn.rounds]) {
            for (const inv of round.toolInvocations)
              executedTools.add(inv.name)
          }
          const finalText = last.content
            .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
            .map(part => part.text)
            .join('\n')
          const pretended = detectPretendedToolClaim(finalText, executedTools, name => budget.hasAvailableTool(name))
          if (pretended) {
            pretendRetries += 1
            keepToolEvidence(finalTurn)
            budget.requireCompletion(1, pretended.nudge)
            resume(finalTurn)
            continue
          }
        }
        const check = await readCompletion(options)
        if (check.status === 'incomplete' && !refused && last?.modelCall?.finishReason === 'stop') {
          keepToolEvidence(finalTurn)
          budget.requireCompletion(check.remaining)
          resume(finalTurn)
          continue
        }
        if (!advisory || (check.status !== 'pass' && check.status !== 'blocked' && (check.status !== 'verified' || check.replaceText !== false)))
          keepToolEvidence(finalTurn)
        await reportCompletion(options, finalTurn, check)
        if (!advisory)
          await options.onStreamEvent?.({ type: 'finish' })
      }
      if (finalTurn)
        await options.onGeneratedTurn?.({ ...finalTurn, rounds: [...completedRounds, ...finalTurn.rounds] })
      const usage = mergeGenerationUsage(completedRounds, lastUsage)
      if (usage)
        await options.onUsage?.(usage)
      return
    }
    catch (error) {
      if (error instanceof DecisionStop) {
        await finishDecision(options, error, completedRounds)
        return
      }
      if (!(error instanceof RequestSwitch))
        throw error
      if (options.checkCompletion && !advisory)
        keepToolEvidence(error.partialTurn)
      request = {
        ...requestInput,
        model: error.next.model,
        chatProvider: error.next.chatProvider,
        options: { ...requestInput.options, providerId: error.next.providerId, headers: error.next.headers },
      }
      resume(error.partialTurn)
    }
  }
}

// Runtime auto-degrade: patterns that indicate the model/provider does not support tool calling.
// An error about one tool is not in this list. An invalid schema or a failed tool call
// (`invalid_function_parameters`, `tool_use_failed`) does not show that the model has no tool support.
const TOOLS_RELATED_ERROR_PATTERNS: RegExp[] = [
  /does not support tools/i, // Ollama
  /no endpoints found that support tool use/i, // OpenRouter
  /functions are not supported/i, // Azure AI Foundry
  /unrecognized request argument.+tools/i, // Azure AI Foundry
  /tool use with function calling is unsupported/i, // Google Generative AI
  /does not support function.?calling/i, // Anthropic
  /tools?\s+(is|are)\s+not\s+supported/i, // Cloudflare Workers AI
]

export function isToolRelatedError(error: unknown): boolean {
  const message = String(error)
  return TOOLS_RELATED_ERROR_PATTERNS.some(pattern => pattern.test(message))
}

// Some OpenAI-compatible providers reject content-part arrays.
// Strict Rust gateways can return `invalid type: sequence, expected a string`.
// Python gateways can return `messages.0.content: Input should be a valid string`.
// See: https://github.com/moeru-ai/airi/issues/1500
const CONTENT_ARRAY_RELATED_ERROR_PATTERNS: RegExp[] = [
  /messages\[\d+\][^"]*invalid type:\s*sequence,\s*expected\s+a\s+string/i,
  /messages\.\d+\.content[^"]*(?:expected|should be).*string/i,
]

/**
 * Whether the given error indicates the provider rejected content-part arrays
 * and the caller should auto-degrade to string-only `content` for this model.
 *
 * Use when:
 * - Catching errors thrown by {@link streamFrom} so the chat store can flip
 *   `contentArrayCompatibility` for the failing model key.
 *
 * Expects:
 * - `error` may be an Error instance, a thrown SDK response object, a string,
 *   or anything else; we coerce via `String(error)` and pattern-match.
 *
 * Returns:
 * - `true` when the message matches a known "content array unsupported" wire
 *   format from an OpenAI-compatible gateway, otherwise `false`.
 */
export function isContentArrayRelatedError(error: unknown): boolean {
  const message = String(error)
  return CONTENT_ARRAY_RELATED_ERROR_PATTERNS.some(pattern => pattern.test(message))
}
