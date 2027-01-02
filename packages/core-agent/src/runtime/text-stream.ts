import type { GenerationRequest, HostedTool } from '@proj-airi/provider-inference'
import type { LanguageModel, LanguageModelOptions, Message, StepEndDoneEvent, StepResult, TextEvent, Tool, Usage } from '@xsai/text'

import type { AssistantTurn, Conversation } from '../messages/types'
import type { StreamEvent, StreamOptions } from '../types/llm'
import type { ResolvedStep } from './request-context'

import { hasToolCall, not, streamText } from '@xsai/text'

import { measureContextBudget, resolveContextBudgetLimits } from '../messages/context-budget'
import { conversationToV1Messages, toResponsesProjectedRequest } from '../messages/v1-messages'
import { DecisionStepLimitReached } from './decision-budget'
import { createGeneration } from './generation'
import { createContinuationScope, supportsContentArray, supportsTools } from './request-context'
import { RequestSwitch } from './request-switch'
import { createTaskDispatch, trackLocalToolExecutors } from './task-dispatch'
import { createAiriStreamEventMapper } from './xsai-events'

function buildProviderOptions(request: GenerationRequest, webSearch: HostedTool | undefined): LanguageModelOptions['providerOptions'] {
  if (request.protocol === 'responses') {
    return {
      ...request.config.providerOptions,
      responses: {
        ...request.config.providerOptions?.responses,
        include: ['reasoning.encrypted_content'],
        store: false,
        ...(webSearch ? { tools: [webSearch] } : {}),
      },
    }
  }
  if (request.protocol === 'messages' && webSearch) {
    return {
      ...request.config.providerOptions,
      messages: { ...request.config.providerOptions?.messages, tools: [webSearch] },
    }
  }
  return request.config.providerOptions
}

/** The hosted search tool of a request. Chat Completions turns search on with body fields instead of a tool. */
export function hostedSearchOf(request: GenerationRequest): HostedTool | undefined {
  return request.protocol === 'chat-completions' ? undefined : request.webSearch
}

/**
 * Tool names must be unique in one request. A hosted tool with a name, such as the Messages `web_search` server tool,
 * replaces a local tool of the same name, because the provider runs the same job itself.
 */
function withoutHostedNames(tools: Tool[] | undefined, hosted: HostedTool | undefined): Tool[] | undefined {
  const name = hosted?.name
  if (typeof name !== 'string' || !tools)
    return tools
  const kept = tools.filter(tool => tool.name !== name)
  return kept.length > 0 ? kept : undefined
}

/** The model of a request step. A Chat Completions request searches only through its search model. */
function modelOf(request: GenerationRequest, searchAllowed: boolean): LanguageModel {
  return request.protocol === 'chat-completions' && searchAllowed ? request.searchModel ?? request.model : request.model
}

function toStepResult(event: StepEndDoneEvent): StepResult {
  const { type: _type, ...rest } = event
  const content = event.message.content
  const text = typeof content === 'string'
    ? content
    : content.filter(part => part.type === 'text').map(part => part.text).join('')
  const toolCalls = typeof content === 'string'
    ? []
    : content.filter(part => part.type === 'tool-call')
  return {
    ...rest,
    text,
    toolCalls,
    toolResults: [],
  }
}

function sumUsage(steps: readonly StepResult[]): Usage | undefined {
  const usages = steps.flatMap(step => step.usage ? [step.usage] : [])
  if (usages.length === 0)
    return undefined
  const sum = (key: keyof Usage) => {
    const values = usages.map(usage => usage[key]).filter((value): value is number => value != null)
    return values.length === 0 ? undefined : values.reduce((total, value) => total + value, 0)
  }
  return {
    cacheCreationInputTokens: sum('cacheCreationInputTokens'),
    cacheReadInputTokens: sum('cacheReadInputTokens'),
    inputTokens: sum('inputTokens') ?? 0,
    outputTokens: sum('outputTokens') ?? 0,
    reasoningTokens: sum('reasoningTokens'),
    totalTokens: sum('totalTokens') ?? 0,
  }
}

export interface StreamTextProtocolResult {
  stream: ReadableStream<TextEvent>
  steps: StepResult[]
  mapEvent: (event: TextEvent) => StreamEvent | null
  recordStepEnd: (event: StepEndDoneEvent) => void
  recordToolResult: (content: Extract<Extract<TextEvent, { type: 'content.end' }>['content'], { type: 'tool-result' }>) => void
  finalize: () => { generatedTurn: AssistantTurn, totalUsage: Usage | undefined }
}

/**
 * Runs one xsAI v1 `streamText` session for the protocol of the request.
 * Uses v1 `prepareStep` directly without mutating request options.
 */
export function streamTextProtocol(input: {
  request: GenerationRequest
  /** Whether the request can use the hosted search of its provider. */
  searchAllowed?: boolean
  conversation: Conversation
  scope: string
  supportsContentArray: boolean
  options?: StreamOptions
  tools?: Tool[]
  initialStep?: ResolvedStep
}): StreamTextProtocolResult {
  const initialSearchAllowed = Boolean(input.searchAllowed)
  const initialWebSearch = initialSearchAllowed ? hostedSearchOf(input.request) : undefined
  const initialMessages = input.options?.prepareConversation
    ? []
    : conversationToV1Messages(input.conversation, {
        protocol: input.request.protocol,
        supportsContentArray: input.supportsContentArray,
        scope: input.scope,
      })

  const generation = createGeneration({
    protocol: input.request.protocol,
    turnId: input.options?.requestCorrelation?.turnId ?? input.options?.generationTurnId,
    runId: input.options?.requestCorrelation?.runId,
    model: input.request.config.model,
    scope: input.scope,
    roundOffset: input.options?.generationRoundOffset,
  })

  // The caller's tool choice applies to the first model request of the generation. A choice that forces a tool
  // call on every request leaves the model no way to answer. A configured step budget is handled after tool settlement.
  const callerToolChoice = (steps: readonly StepResult[]) =>
    steps.length === 0 && !input.options?.generationRoundOffset ? input.options?.toolChoice : undefined

  const dispatch = createTaskDispatch(input.options)
  const guardModel = (model: LanguageModel) => dispatch ? dispatch.wrap(model) : model
  const initialTools = trackLocalToolExecutors(withoutHostedNames(input.tools, initialWebSearch), input.options)
  let stepCount = 0

  const stream = streamText(guardModel(modelOf(input.request, initialSearchAllowed)), {
    input: initialMessages,
    headers: input.options?.headers,
    signal: input.options?.abortSignal,
    temperature: input.options?.temperature,
    topP: input.options?.topP,
    maxOutputTokens: input.options?.maxTokens,
    reasoningEffort: input.request.config.reasoningEffort,
    providerOptions: buildProviderOptions(input.request, initialWebSearch),
    includeRawEvents: input.request.protocol === 'responses',
    tools: initialTools,
    toolChoice: callerToolChoice([]),
    // A configured budget stops only after the current model step settles all tool calls.
    stopWhen: not(hasToolCall()),
    prepareStep: async ({ steps }) => {
      const completed = generation.snapshot(steps)
      input.options?.abortSignal?.throwIfAborted()
      const completedSteps = (input.options?.generationRoundOffset ?? 0) + steps.length
      if (input.options?.maxSteps !== undefined && completedSteps >= input.options.maxSteps) {
        throw new DecisionStepLimitReached(completed, input.options.maxSteps, completedSteps)
      }

      const resolveStep = input.options?.resolveStep
      let next: ResolvedStep | undefined
      let stepRequest: GenerationRequest = input.request
      let stepHeaders = input.options?.headers
      let stepTools: Tool[] | undefined = initialTools
      let stepSearchAllowed = initialSearchAllowed
      let stepWebSearch = initialWebSearch
      let contentArraySupported = input.supportsContentArray
      let stepTemperature = input.options?.temperature
      let stepTopP = input.options?.topP
      let stepMaxOutputTokens = input.options?.maxTokens

      if (resolveStep) {
        const firstStep = stepCount === 0 && input.initialStep
        next = firstStep || await resolveStep()

        const nextRequest = firstStep
          ? input.request
          : next.chatProvider.generation(next.model)
        const nextScope = createContinuationScope(nextRequest.config, { ...input.options, providerId: next.providerId })
        if (nextRequest.protocol !== input.request.protocol || nextScope !== input.scope) {
          if (dispatch)
            throw new Error('Task working sets cannot change provider or model mid-turn')
          throw new RequestSwitch(next, completed)
        }
        stepRequest = nextRequest
        stepHeaders = next.headers
        const toolsSupported = supportsTools(next.model, nextRequest, input.options)
        stepSearchAllowed = toolsSupported && input.options?.providerTools !== false && !input.options?.contextDispatch
        stepWebSearch = stepSearchAllowed ? hostedSearchOf(nextRequest) : undefined
        stepTools = toolsSupported && next.tools?.length ? trackLocalToolExecutors(withoutHostedNames(next.tools, stepWebSearch), input.options) : undefined
        contentArraySupported = supportsContentArray(next.model, nextRequest, input.options)
        stepTemperature = next.temperature
        stepTopP = next.topP
        stepMaxOutputTokens = next.maxTokens ?? input.options?.maxTokens
      }

      const stepProviderOptions = buildProviderOptions(stepRequest, stepWebSearch)
      const stepReasoningEffort = stepRequest.config.reasoningEffort
      const hasAnyTools = Boolean(stepTools?.length || stepWebSearch)
      const stepToolChoice = !next || hasAnyTools ? callerToolChoice(steps) : undefined

      const project = (conversation: Conversation): Message[] => {
        const projected = conversationToV1Messages(conversation, {
          protocol: stepRequest.protocol,
          supportsContentArray: contentArraySupported,
          scope: input.scope,
        })
        if (!next)
          return projected
        const systemIndex = projected.findIndex(message => message.role === 'system')
        const systemMessage = projected[systemIndex]
        if (systemMessage?.role === 'system')
          projected[systemIndex] = { ...systemMessage, content: next.systemPrompt }
        else if (next.systemPrompt)
          projected.unshift({ role: 'system', content: next.systemPrompt })
        return projected
      }

      const contextWindowTokens = next ? next.contextWindowTokens : input.options?.contextWindowTokens
      let stepInput: Message[] | undefined
      if (dispatch || input.options?.prepareConversation || input.options?.prepareStringContent || next) {
        const modelMaxOutputTokens = next ? next.modelMaxOutputTokens : input.options?.modelMaxOutputTokens
        const requestedOutputTokens = typeof stepMaxOutputTokens === 'number' ? stepMaxOutputTokens : undefined
        const contextBudgetLimits = resolveContextBudgetLimits({
          contextWindowTokens,
          requestedOutputTokens,
          modelMaxOutputTokens,
        })
        const projectedRequest = (source: Conversation) => {
          const messages = project(source)
          if (stepRequest.protocol === 'responses') {
            return toResponsesProjectedRequest({
              messages,
              tools: stepTools,
              webSearch: stepWebSearch,
              toolChoice: stepToolChoice,
              reasoningEffort: stepReasoningEffort,
            })
          }
          return { messages, tools: stepTools }
        }
        let conversation: Conversation = completed.rounds.length
          ? { turns: [...input.conversation.turns, completed] }
          : input.conversation
        conversation = await input.options?.prepareConversation?.(conversation, {
          model: next?.model ?? stepRequest.config.model,
          providerId: next?.providerId ?? input.options?.providerId,
          request: stepRequest,
          scope: input.scope,
          contextWindowTokens,
          modelMaxOutputTokens,
          requestedOutputTokens,
          contextBudgetLimits: contextBudgetLimits.source === 'provider-model-metadata' ? contextBudgetLimits : undefined,
          measureContextBytes: source => new TextEncoder().encode(JSON.stringify(projectedRequest(source))).byteLength,
          measureContextBudget: source => measureContextBudget(projectedRequest(source)),
          readProjectedRequest: projectedRequest,
          supportsVisionInput: (!dispatch || contentArraySupported)
            && (next ? next.supportsVisionInput === true : input.options?.supportsVisionInput === true),
        }) ?? conversation
        input.options?.abortSignal?.throwIfAborted()
        stepInput = project(conversation)
      }
      if (dispatch && stepInput)
        dispatch.expectInput(stepInput)

      stepCount += 1
      generation.prepareStep({
        model: next?.model ?? stepRequest.config.model,
        providerId: next?.providerId ?? input.options?.providerId,
        contextWindowTokens,
      }, input.scope)

      return {
        model: guardModel(modelOf(stepRequest, stepSearchAllowed)),
        headers: stepHeaders,
        ...(stepInput !== undefined ? { input: stepInput } : {}),
        tools: stepTools,
        toolChoice: stepToolChoice,
        temperature: stepTemperature,
        topP: stepTopP,
        maxOutputTokens: stepMaxOutputTokens,
        reasoningEffort: stepReasoningEffort,
        providerOptions: stepProviderOptions,
      }
    },
  })

  const steps: StepResult[] = []
  const mapEvent = createAiriStreamEventMapper()

  return {
    stream,
    steps,
    mapEvent,
    recordStepEnd(event: StepEndDoneEvent) {
      steps.push(toStepResult(event))
    },
    recordToolResult(content) {
      const step = steps.at(-1)
      if (step)
        step.toolResults.push(content)
    },
    finalize() {
      return {
        generatedTurn: generation.snapshot(steps),
        totalUsage: sumUsage(steps),
      }
    },
  }
}
