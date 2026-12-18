import type { GenerationRequest, ResponsesConfig } from '@proj-airi/provider-inference'
import type { ItemParam, ResponsesOptions } from '@xsai-ext/responses'
import type { CompletionStep, Tool } from '@xsai/shared-chat'

import type { ProjectionEntry } from '../messages/turns'
import type { Citation, Conversation, InputSegment, MessageSegment } from '../messages/types'
import type { StreamEvent, StreamOptions } from '../types/llm'
import type { ResolvedStep } from './request-context'

import { responses } from '@xsai-ext/responses'
import { hasToolCall, not } from '@xsai/shared-chat'

import { measureContextBudget, resolveContextBudgetLimits } from '../messages/context-budget'
import { renderSegmentText } from '../messages/render-context'
import { projectInput, projectRound, projectStopReason } from '../messages/turns'
import { DecisionStepLimitReached } from './decision-budget'
import { createGeneration } from './generation'
import { createContinuationScope, mergeRequestHeaders, replaceProviderConfig, supportsTools } from './request-context'
import { RequestSwitch } from './request-switch'
import { createTaskDispatch, trackLocalToolExecutors } from './task-dispatch'
import { toAiriStreamEvent } from './xsai-events'

type InputContent = Exclude<Extract<ItemParam, { role: 'user' }>['content'], string>

function inputPart(segment: MessageSegment): InputContent[number] {
  switch (segment.type) {
    case 'image': return { type: 'input_image', image_url: segment.url, detail: segment.detail }
    case 'file':
      if (segment.providerFileId)
        throw new Error('Responses file references require native input Items')
      return { type: 'input_file', file_data: segment.data, filename: segment.name, file_url: segment.url }
    // The caller sends audio only to an endpoint that accepts it, see `supportsResponsesAudioInputEndpoint`.
    case 'audio': return { type: 'input_audio', input_audio: { data: segment.data, format: segment.format } }
    default: return { type: 'input_text', text: renderSegmentText(segment) }
  }
}

/** A tool result accepts the input parts of a user message, except audio. */
function toolOutputPart(segment: MessageSegment) {
  const part = inputPart(segment)
  if (part.type === 'input_audio')
    throw new Error('Responses tool output does not support audio')
  return part
}

function renderMessage(message: ProjectionEntry): ItemParam[] {
  const items: ItemParam[] = []
  const role = message.role === 'context' || message.role === 'event' || message.role === 'summary' ? 'user' : message.role
  let parts: MessageSegment[] = []
  function flush() {
    if (!parts.length)
      return
    if (role === 'tool')
      throw new Error('Tool messages require a correlated tool result')
    if (role === 'assistant') {
      const content = parts.map(part => part.type === 'refusal'
        ? { type: 'refusal' as const, refusal: part.text }
        : { type: 'output_text' as const, text: renderSegmentText(part) })
      items.push({ type: 'message', role, content })
    }
    else if (role === 'user') {
      const content = parts.map(inputPart)
      items.push({ type: 'message', role, content: content.every(part => part.type === 'input_text') ? content.map(part => part.text).join('') : content })
    }
    else {
      items.push({ type: 'message', role, content: parts.map(part => ({ type: 'input_text', text: renderSegmentText(part) })) })
    }
    parts = []
  }
  for (const segment of message.segments) {
    if (segment.type === 'tool-call') {
      if (role !== 'assistant')
        throw new Error('Only assistant messages can invoke tools')
      flush()
      items.push({ type: 'function_call', call_id: segment.callId, name: segment.name, arguments: segment.arguments })
    }
    else if (segment.type === 'tool-result') {
      flush()
      const content = segment.content.map(toolOutputPart)
      items.push({ type: 'function_call_output', call_id: segment.callId, output: content.every(part => part.type === 'input_text') ? content.map(part => part.text).join('') : content })
    }
    else {
      parts.push(segment)
    }
  }
  flush()
  return items
}

function renderConversation(conversation: Conversation, scope: string): ItemParam[] {
  return conversation.turns.flatMap((turn) => {
    if (turn.type !== 'assistant')
      return renderMessage(projectInput(turn))
    const items = turn.rounds.flatMap((round) => {
      const continuation = round.continuation
      if (continuation?.protocol === 'responses' && continuation.scope === scope) {
        if (!Array.isArray(continuation.data))
          throw new Error('Responses continuation must contain an item array')
        return continuation.data
      }
      return projectRound(round).flatMap(renderMessage)
    })
    const stopReason = projectStopReason(turn)
    return stopReason ? [...items, ...renderMessage(stopReason)] : items
  })
}

function readToolResultContent(content: Extract<ItemParam, { type: 'function_call_output' }>['output']): InputSegment[] {
  if (typeof content === 'string')
    return [{ type: 'text', text: content }]
  return content.map((part) => {
    switch (part.type) {
      case 'input_text': return { type: 'text', text: part.text }
      case 'input_image':
        if (!part.image_url)
          throw new Error('Responses image output requires a URL')
        return { type: 'image', url: part.image_url, detail: part.detail ?? undefined }
      case 'input_file':
        if (part.file_data != null && part.file_url == null)
          return { type: 'file', data: part.file_data, name: part.filename ?? undefined }
        if (part.file_url != null && part.file_data == null)
          return { type: 'file', url: part.file_url, name: part.filename ?? undefined }
        throw new Error('Responses file requires exactly one source')
      case 'input_video': throw new Error('Video tool output is not supported by the conversation model')
    }
    throw new Error('Unsupported Responses tool output')
  })
}

type AssistantContent = Exclude<Extract<ItemParam, { role: 'assistant' }>['content'], string>[number]

function readCitations(part: Extract<AssistantContent, { type: 'output_text' }>): Citation[] | undefined {
  return part.annotations?.map(entry => ({
    url: entry.url,
    title: entry.title,
    startIndex: entry.start_index,
    endIndex: entry.end_index,
  }))
}

function readOutput(items: ItemParam[]): ProjectionEntry[] {
  return items.flatMap<ProjectionEntry>((item, index) => {
    const id = `output-${index}`
    if (item.type === 'function_call')
      return [{ id, role: 'assistant', segments: [{ type: 'tool-call', callId: item.call_id, name: item.name, arguments: item.arguments }] }]
    if (item.type === 'function_call_output')
      return [{ id, role: 'tool', segments: [{ type: 'tool-result', callId: item.call_id, content: readToolResultContent(item.output) }] }]
    if (item.type === 'message' && item.role === 'assistant') {
      const segments: Extract<ProjectionEntry, { role: 'assistant' }>['segments'] = typeof item.content === 'string'
        ? [{ type: 'text', text: item.content }]
        : item.content.map((part) => {
            if (part.type === 'output_text')
              return { type: 'text', text: part.text, citations: readCitations(part) }
            if (part.type === 'refusal')
              return { type: 'refusal', text: part.refusal }
            throw new Error('Unsupported Responses assistant content')
          })
      return [{ id, role: 'assistant', segments }]
    }
    // These native records have no portable message content. Search citations
    // already belong to the assistant text; opaque state stays in continuation.
    if (item.type === 'reasoning' || item.type === 'compaction' || item.type === 'web_search_call')
      return []
    throw new Error(`Unsupported Responses output item: ${item.type}`)
  })
}

function toolChoice(choice: StreamOptions['toolChoice']): NonNullable<ResponsesOptions['toolChoice']> | undefined {
  if (choice == null || typeof choice === 'string')
    return choice
  if (choice.type === 'function')
    return { type: 'function', name: choice.function.name }
  return { type: 'allowed_tools', mode: choice.mode, tools: choice.tools.map(tool => ({ type: 'function', name: tool.function.name })) }
}

/**
 * Projects context directly into Responses and runs stateless tool steps.
 * Only a fully settled generation produces a generated turn for the caller to commit.
 */
export function streamResponses(input: {
  config: ResponsesConfig
  webSearch?: boolean
  conversation: Conversation
  scope: string
  options?: StreamOptions
  tools?: Tool[]
  initialStep?: ResolvedStep
  onEvent: (event: StreamEvent) => Promise<void>
}) {
  // Request preparation can translate media that this protocol cannot render directly.
  const items = input.options?.prepareConversation ? [] : renderConversation(input.conversation, input.scope)
  const scopes: string[] = []
  const generation = createGeneration({
    turnId: input.options?.requestCorrelation?.turnId ?? input.options?.generationTurnId,
    runId: input.options?.requestCorrelation?.runId,
    model: input.config.model,
    roundOffset: input.options?.generationRoundOffset,
    continuation: (data: ItemParam[], index) => ({ protocol: 'responses' as const, scope: scopes[index] ?? input.scope, data }),
    project: item => readOutput([item]),
  })
  // The caller's tool choice applies to the first model request of the generation. A choice that forces a tool
  // call on every request leaves the model no way to answer. A configured step budget is handled after tool settlement.
  const callerToolChoice = (steps: readonly CompletionStep[]) =>
    steps.length === 0 && !input.options?.generationRoundOffset ? input.options?.toolChoice : undefined
  let providerConfigKeys = Object.keys(input.config)
  const dispatch = createTaskDispatch(input.options, 'responses')
  const tools = trackLocalToolExecutors(input.tools, input.options)
  const requestOptions: ResponsesOptions = {
    ...input.config,
    ...(dispatch ? { fetch: dispatch.fetch(input.config.fetch) } : {}),
    prepareStep: async ({ input: current, steps }: { input: ItemParam[], steps: CompletionStep[] }) => {
      const sdkInput = current
      const completed = generation.snapshot(current, steps)
      input.options?.abortSignal?.throwIfAborted()
      const completedSteps = (input.options?.generationRoundOffset ?? 0) + steps.length
      if (input.options?.maxSteps !== undefined && completedSteps >= input.options.maxSteps) {
        const partialTurn = await generation.complete(Promise.resolve(current), Promise.resolve(steps))
        throw new DecisionStepLimitReached(partialTurn, input.options.maxSteps, completedSteps)
      }
      const resolveStep = input.options?.resolveStep
      let next: ResolvedStep | undefined
      let request: GenerationRequest = { protocol: 'responses', config: input.config, webSearch: input.webSearch ?? false }
      if (resolveStep) {
        const firstStep = scopes.length === 0 && input.initialStep
        next = firstStep || await resolveStep()

        const nextRequest = firstStep
          ? { protocol: 'responses' as const, config: input.config, webSearch: input.webSearch ?? false }
          : next.chatProvider.generation(next.model)
        const nextScope = createContinuationScope(nextRequest.config, { ...input.options, providerId: next.providerId })
        if (nextRequest.protocol !== 'responses' || nextScope !== input.scope) {
          if (dispatch)
            throw new Error('Task working sets cannot change provider or model mid-turn')
          const partialTurn = await generation.complete(Promise.resolve(current), Promise.resolve(steps))
          throw new RequestSwitch(next, partialTurn)
        }
        request = nextRequest

        // NOTICE:
        // xsAI 0.5 prepareStep returns only input, model, and toolChoice.
        // It reads other options afterward but snapshots toolChoice beforehand.
        // Source: @xsai-ext/responses 0.5 createReader and @xsai/shared-chat resolvePrepareStep.
        // Remove this mutation when xsAI supports typed provider options for each step.
        const toolsSupported = supportsTools(next.model, nextRequest, input.options)
        const nextTools = toolsSupported ? trackLocalToolExecutors(next.tools, input.options) : undefined
        providerConfigKeys = replaceProviderConfig(requestOptions, providerConfigKeys, nextRequest.config)
        Object.assign(requestOptions, {
          apiKey: nextRequest.config.apiKey,
          fetch: dispatch ? dispatch.fetch(nextRequest.config.fetch) : nextRequest.config.fetch,
          reasoning: nextRequest.config.reasoning,
          temperature: next.temperature,
          topP: next.topP,
          maxOutputTokens: next.maxTokens ?? input.options?.maxTokens,
          headers: mergeRequestHeaders(nextRequest.config.headers, next.headers),
          tools: toolsSupported && nextRequest.webSearch && input.options?.providerTools !== false
            ? [...(nextTools ?? []), { type: 'web_search' as const }]
            : nextTools,
          toolChoice: undefined,
        })
      }
      const project = (conversation: Conversation) => {
        const projected = renderConversation(conversation, input.scope)
        if (!next)
          return projected
        const systemIndex = projected.findIndex(item => item.type === 'message' && item.role === 'system')
        const systemMessage = projected[systemIndex]
        if (systemMessage?.type === 'message' && systemMessage.role === 'system')
          projected[systemIndex] = { ...systemMessage, content: next.systemPrompt }
        else if (next.systemPrompt)
          projected.unshift({ type: 'message', role: 'system', content: next.systemPrompt })
        return projected
      }
      const resolvedToolChoice = !next || requestOptions.tools?.length ? toolChoice(callerToolChoice(steps)) : undefined
      if (input.options?.prepareConversation || next) {
        const contextWindowTokens = next ? next.contextWindowTokens : input.options?.contextWindowTokens
        const modelMaxOutputTokens = next ? next.modelMaxOutputTokens : input.options?.modelMaxOutputTokens
        const requestedOutputTokens = typeof requestOptions.maxOutputTokens === 'number' ? requestOptions.maxOutputTokens : undefined
        const contextBudgetLimits = resolveContextBudgetLimits({
          contextWindowTokens,
          requestedOutputTokens,
          modelMaxOutputTokens,
        })
        const projectedRequest = (source: Conversation) => ({
          input: project(source),
          reasoning: requestOptions.reasoning,
          tool_choice: resolvedToolChoice,
          tools: requestOptions.tools?.map(tool => tool.type === 'function'
            ? { type: 'function' as const, description: tool.function.description ?? null, name: tool.function.name, parameters: tool.function.parameters, strict: tool.function.strict ?? true }
            : tool),
        })
        const conversation = await input.options?.prepareConversation?.(completed.rounds.length
          ? { turns: [...input.conversation.turns, completed] }
          : input.conversation, {
          model: next?.model ?? input.config.model,
          providerId: next?.providerId ?? input.options?.providerId,
          request,
          scope: input.scope,
          contextWindowTokens,
          modelMaxOutputTokens,
          requestedOutputTokens,
          contextBudgetLimits: contextBudgetLimits.source === 'provider-model-metadata' ? contextBudgetLimits : undefined,
          measureContextBytes: source => new TextEncoder().encode(JSON.stringify(projectedRequest(source))).byteLength,
          measureContextBudget: source => measureContextBudget(projectedRequest(source)),
          readProjectedRequest: projectedRequest,
          supportsVisionInput: next ? next.supportsVisionInput === true : input.options?.supportsVisionInput === true,
        }) ?? { turns: [...input.conversation.turns, ...(completed.rounds.length ? [completed] : [])] }
        input.options?.abortSignal?.throwIfAborted()
        current = project(conversation)
      }
      dispatch?.expectPayload(current, requestOptions.tools?.filter(tool => tool.type === 'function'))
      scopes.push(input.scope)
      generation.prepareStep({ input: sdkInput, model: next?.model })

      return { input: current, model: next?.model ?? input.config.model, toolChoice: resolvedToolChoice }
    },
    input: items,
    store: false,
    include: ['reasoning.encrypted_content'],
    abortSignal: input.options?.abortSignal,
    temperature: input.options?.temperature,
    topP: input.options?.topP,
    maxOutputTokens: input.options?.maxTokens,
    headers: mergeRequestHeaders(input.config.headers, input.options?.headers),
    tools: input.webSearch ? [...(tools ?? []), { type: 'web_search' }] : tools,
    // A configured budget stops only after the current model step settles all tool calls.
    stopWhen: not(hasToolCall()),
    onEvent: async (event) => {
      const mapped = toAiriStreamEvent(event)
      if (mapped)
        await input.onEvent(mapped)
    },
    onNativeEvent: async (event) => {
      if (event.type !== 'response.output_item.done' && event.type !== 'response.output_item.added')
        return
      const item = event.item
      if (item?.type === 'web_search_call')
        await input.onEvent({ type: 'search', id: item.id, status: item.status })
      if (event.type === 'response.output_item.done' && item?.type === 'message' && item.role === 'assistant') {
        for (const part of item.content) {
          if (part.type !== 'output_text')
            continue
          const citations = readCitations(part)
          if (citations?.length)
            await input.onEvent({ type: 'citations', citations })
        }
      }
    },
  }
  const result = responses(requestOptions)
  const generatedTurn = generation.complete(result.input, result.steps)
  return { ...result, generatedTurn }
}
