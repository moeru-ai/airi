import type { CommonContentPart } from '@proj-airi/core-agent'
import type { ExecutableTool, Tool, ToolExecuteOptions } from '@xsai/text'

import type { ChatAssistantMessage, ChatHistoryItem, ChatSlicesToolCallResult } from '../types/chat'

import { errorMessageFrom } from '@moeru/std'
import { chatContentToInputSegments } from '@proj-airi/core-agent'
import { isComputerUseTool } from '@proj-airi/stage-shared/computer-use'

import { CARD_STEP_TOOL_NAME, REDO_CARD_STEP_TOOL_NAME } from '../libs/bubble-cards/card-step'
import { JUDGE_RECIPE_TOOL_NAME } from '../tools/judge-recipe'
import { FORGET_MEMORY_TOOL_NAME, READ_MEMORY_TOOL_NAME, WRITE_MEMORY_TOOL_NAME } from '../tools/memory'
import { PROPOSE_RECIPE_TOOL_NAME } from '../tools/propose-recipe'
import { USE_RECIPE_TOOL_NAME } from '../tools/use-recipe'
import { WAKE_WORDS_TOOL_NAME } from '../tools/wake-words'
import { toolNameFrom } from './ai/chat-llm/tool-resolver'

/**
 * Tools that the chat builds for each send, from the recipes, the memory, or the character of its session.
 * They never enter the tool registry, so a rerun cannot rebuild them. See `withRunTools` and `prepareSend` in `stores/chat.ts`.
 */
const SEND_BUILT_TOOL_NAMES: ReadonlySet<string> = new Set([
  USE_RECIPE_TOOL_NAME,
  JUDGE_RECIPE_TOOL_NAME,
  PROPOSE_RECIPE_TOOL_NAME,
  CARD_STEP_TOOL_NAME,
  REDO_CARD_STEP_TOOL_NAME,
  READ_MEMORY_TOOL_NAME,
  WRITE_MEMORY_TOOL_NAME,
  FORGET_MEMORY_TOOL_NAME,
  WAKE_WORDS_TOOL_NAME,
])

/** Whether a rerun can rebuild the tool of a call. Without that, a rerun replaces the stored result with an error. */
export function canRerunToolCall(toolName: string) {
  return !isComputerUseTool(toolName) && !SEND_BUILT_TOOL_NAMES.has(toolName)
}

/** Identifies one tool invocation inside the selected assistant message. */
export interface ToolCallRerunRequest {
  /** Required when the provider repeats a call id across rounds. */
  invocationId?: string
  toolCallId: string
  toolName: string
  args: string
}

/** The history component attaches its message location before forwarding the rerun. */
export interface ChatToolCallRerunEvent extends ToolCallRerunRequest {
  message: ChatHistoryItem
  index: number
  key: string | number
}

/** History location and runtime selection for a tool rerun. */
export interface ToolCallRerunPayload<TToolset extends string = string> extends ToolCallRerunRequest {
  sessionId?: string
  messageId?: string
  index?: number
  toolset?: TToolset
}

interface ExecuteToolCallRerunOptions<TToolset extends string = string> {
  messages: ChatHistoryItem[]
  payload: ToolCallRerunPayload<TToolset>
  resolveTools: () => Promise<Tool[]>
}

type ToolCallResultInput = Omit<ChatSlicesToolCallResult, 'type'>

/** The execution options of a rerun. They also carry the AIRI history that a tool may read. */
interface RerunExecuteOptions extends ToolExecuteOptions {
  messages: ChatHistoryItem[]
}

/**
 * Converts a tool result into the stored history shape.
 *
 * `@xsai/text` image parts become AIRI `image_url` parts. A result in any other shape is JSON text.
 *
 * @example
 * normalizeToolResult([{ type: 'image', data: 'data:image/png;base64,aW1hZ2U=' }])
 * // => [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }]
 */
function normalizeToolResult(result: unknown): string | CommonContentPart[] {
  if (typeof result === 'string')
    return result
  if (!Array.isArray(result))
    return JSON.stringify(result)
  return result.map((part): CommonContentPart => {
    if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'image' && 'data' in part)
      return { type: 'image_url', image_url: { url: String(part.data) } }
    return part as CommonContentPart
  })
}

function findInvocation(message: ChatAssistantMessage, callId: string, invocationId?: string) {
  const candidates = message.generationTranscript?.rounds.flatMap((round, roundIndex) =>
    round.toolInvocations.filter(call => call.callId === callId).map(call => ({ call, roundIndex })),
  )
  if (invocationId !== undefined) {
    const matches = candidates?.filter(candidate => candidate.call.id === invocationId)
    if (!candidates || matches?.length !== 1)
      throw new Error(`Tool invocation "${invocationId}" is missing or ambiguous.`)
    return { ...matches[0], occurrence: candidates.indexOf(matches[0]) }
  }
  if (candidates && candidates.length > 1)
    throw new Error(`Tool call "${callId}" is ambiguous. Select an invocation.`)
  return candidates?.[0] ? { ...candidates[0], occurrence: 0 } : undefined
}

/**
 * Replaces one execution and its display results, preserving their order.
 * Native continuation for this round and later rounds becomes stale after the edit.
 * Repeated provider call ids require an AIRI invocation id.
 */
export function replaceToolCallResult(message: ChatAssistantMessage, result: ToolCallResultInput, invocationId?: string): ChatAssistantMessage {
  const target = findInvocation(message, result.id, invocationId)
  const occurrence = target?.occurrence ?? 0
  const toolResult = { id: result.id, isError: result.isError, result: result.result }
  const resultSlice: ChatSlicesToolCallResult = { type: 'tool-call-result', ...toolResult }
  let generationTranscript = message.generationTranscript
  if (generationTranscript && target) {
    generationTranscript = {
      ...generationTranscript,
      rounds: generationTranscript.rounds.map((round, index) => index < target.roundIndex
        ? round
        : {
            ...round,
            // Later native rounds depend on the old result, even when their executions do not change.
            continuation: undefined,
            toolInvocations: round.toolInvocations.map(call => index !== target.roundIndex || call.id !== target.call.id
              ? call
              : { ...call, execution: { status: result.isError ? 'failed' : 'succeeded', output: chatContentToInputSegments(result.result) } }),
          }),
    }
  }
  // Display and imported provider results follow occurrence order for each call id.
  // Their protocol envelopes do not carry AIRI invocation ids.
  let providerOccurrence = 0
  let sliceOccurrence = 0
  let storedOccurrence = 0
  let replaced = false
  const toolResults = message.tool_results.map((item) => {
    if (item.id !== result.id || storedOccurrence++ !== occurrence)
      return item
    replaced = true
    return toolResult
  })
  if (!replaced)
    toolResults.push(toolResult)
  return {
    ...message,
    generationTranscript,
    providerTranscript: message.providerTranscript?.map((item) => {
      if (item.role === 'tool' && item.tool_call_id === result.id && providerOccurrence++ === occurrence)
        return { ...item, content: result.result ?? '' }
      return item
    }),
    slices: message.slices.map((slice) => {
      if (slice.type === 'tool-call-result' && slice.id === result.id && sliceOccurrence++ === occurrence)
        return resultSlice
      return slice
    }),
    tool_results: toolResults,
  }
}

/**
 * Re-executes a stored tool call with supplied arguments and returns updated chat history.
 *
 * The resolver is injected so callers can choose the runtime-specific tool list
 * without coupling this helper to app-local stores, Electron IPC, or browser state.
 */
export async function executeToolCallRerun<TToolset extends string = string>(
  options: ExecuteToolCallRerunOptions<TToolset>,
): Promise<ChatHistoryItem[]> {
  const { messages, payload } = options
  if (isComputerUseTool(payload.toolName))
    throw new Error('A desktop tool cannot rerun a stored call. Start a new request.')

  const targetIndex = findTargetMessageIndex(messages, payload)
  const targetMessage = messages[targetIndex]

  if (targetMessage?.role !== 'assistant')
    throw new Error('Tool call rerun target must be an assistant message.')

  if (!hasMatchingToolCall(targetMessage, payload))
    throw new Error(`Assistant message does not contain tool call "${payload.toolCallId}" for "${payload.toolName}".`)

  const invocation = findInvocation(targetMessage, payload.toolCallId, payload.invocationId)
  if (invocation && invocation.call.name !== payload.toolName)
    throw new Error('The selected invocation does not match the tool name.')

  const replaceTargetMessage = (result: ToolCallResultInput) => messages.map((item, itemIndex) => {
    if (itemIndex !== targetIndex)
      return item

    return replaceToolCallResult(targetMessage, result, payload.invocationId)
  })

  const tools = await options.resolveTools()
  const tool = tools.find(candidate => toolNameFrom(candidate) === payload.toolName) as ExecutableTool | undefined
  if (tool == null || !tool.execute) {
    return replaceTargetMessage({
      id: payload.toolCallId,
      isError: true,
      result: `Tool "${payload.toolName}" is not available for rerun in this runtime.`,
    })
  }

  const parsedArgs = parseToolCallArgs(payload.args)
  if (!parsedArgs.ok) {
    return replaceTargetMessage({
      id: payload.toolCallId,
      isError: true,
      result: `Invalid tool call arguments JSON: ${parsedArgs.message}`,
    })
  }

  try {
    // NOTICE:
    // Rerun tools receive AIRI history, which can contain local-only `error` entries.
    // `@xsai/text` options carry only `callId` and `signal`. Filtering would change tool context.
    // Source/context: this rerun boundary.
    // Removal condition: `@xsai/text` accepts runtime-owned message envelopes in options.
    const executeOptions: RerunExecuteOptions = {
      callId: payload.toolCallId,
      messages,
    }
    const result = await tool.execute(parsedArgs.value, executeOptions)

    return replaceTargetMessage({
      id: payload.toolCallId,
      result: normalizeToolResult(result),
    })
  }
  catch (error) {
    return replaceTargetMessage({
      id: payload.toolCallId,
      isError: true,
      result: `Tool call error for "${payload.toolName}": ${errorMessageFrom(error) ?? String(error)}`,
    })
  }
}

function findTargetMessageIndex(messages: ChatHistoryItem[], payload: ToolCallRerunPayload): number {
  if (payload.messageId != null) {
    const index = messages.findIndex(message => message.id === payload.messageId)
    if (index !== -1)
      return index
  }

  if (payload.index != null)
    return payload.index

  return -1
}

function hasMatchingToolCall(message: ChatAssistantMessage, payload: ToolCallRerunPayload): boolean {
  return message.slices.some(slice =>
    slice.type === 'tool-call'
    && slice.toolCall.toolCallId === payload.toolCallId
    && slice.toolCall.toolName === payload.toolName,
  )
}

function parseToolCallArgs(args: string): { ok: true, value: unknown } | { ok: false, message: string } {
  const trimmedArgs = args.trim()
  if (trimmedArgs === '')
    return { ok: true, value: {} }

  try {
    return { ok: true, value: JSON.parse(trimmedArgs) as unknown }
  }
  catch (error) {
    return { ok: false, message: errorMessageFrom(error) ?? String(error) }
  }
}
