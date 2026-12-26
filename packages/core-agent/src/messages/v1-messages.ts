import type { GenerationRequest } from '@proj-airi/provider-inference'
import type {
  AssistantMessageContent,
  Message,
  Tool,
  ToolChoice,
  ToolResultPart,
  ToolResultPartContent,
  UserMessageContent,
} from '@xsai/text'

import type { ProjectionEntry } from './turns'
import type { Conversation, GenerationRound, InputSegment, MessageSegment } from './types'

import { renderSegmentText } from './render-context'
import { isSettled, projectInput, projectRound, projectStopReason } from './turns'

function toAudioDataUrl(data: string, format: 'wav' | 'mp3'): string {
  if (data.startsWith('data:'))
    return data
  return `data:audio/${format === 'mp3' ? 'mpeg' : format};base64,${data}`
}

function toV1UserPart(
  segment: MessageSegment,
  protocol: GenerationRequest['protocol'],
  supportsContentArray: boolean,
): UserMessageContent | undefined {
  switch (segment.type) {
    case 'image':
      if (!supportsContentArray)
        return undefined
      return { type: 'image', data: segment.url, ...(segment.detail ? { detail: segment.detail } : {}) }
    case 'audio':
      if (!supportsContentArray)
        return undefined
      return { type: 'audio', data: toAudioDataUrl(segment.data, segment.format) }
    case 'file':
      if (!supportsContentArray)
        return undefined
      if (segment.providerFileId)
        throw new Error('File provider references require native provider items')
      if (protocol === 'chat-completions' && segment.url)
        throw new Error('Chat Completions does not support file URLs')
      return {
        type: 'file',
        data: segment.data ?? segment.url!,
        ...(segment.name ? { filename: segment.name } : {}),
      }
    default:
      return { type: 'text', text: renderSegmentText(segment) }
  }
}

function toV1ToolResultOutput(
  segments: InputSegment[],
  protocol: GenerationRequest['protocol'],
  supportsContentArray: boolean,
): string | ToolResultPartContent[] {
  if (!supportsContentArray || segments.every(segment => segment.type === 'text'))
    return segments.filter(segment => segment.type === 'text').map(segment => segment.text).join('')

  const parts: ToolResultPartContent[] = []
  for (const segment of segments) {
    if (segment.type === 'text') {
      parts.push({ type: 'text', text: segment.text })
    }
    else if (segment.type === 'image') {
      parts.push({ type: 'image', data: segment.url, ...(segment.detail ? { detail: segment.detail } : {}) })
    }
    else if (segment.type === 'audio') {
      if (protocol === 'responses')
        throw new Error('Responses tool output does not support audio')
    }
  }

  if (parts.every(part => part.type === 'text'))
    return parts.map(part => part.text).join('')

  return parts
}

function flattenV1Message(message: Message): Message {
  if (typeof message.content === 'string')
    return message

  if (message.role === 'system')
    return { ...message, content: message.content.map(part => part.text).join('') }

  if (message.role === 'assistant') {
    const hasNonTextParts = message.content.some(part => part.type !== 'text' && part.type !== 'refusal')
    if (!hasNonTextParts) {
      return {
        ...message,
        content: message.content.map(part => part.type === 'text' ? part.text : part.type === 'refusal' ? part.refusal : '').join(''),
      }
    }
    return {
      ...message,
      content: message.content.map(part => part.type === 'refusal' ? { type: 'text' as const, text: part.refusal } : part),
    }
  }

  const toolResults: ToolResultPart[] = []
  const textParts: string[] = []
  for (const part of message.content) {
    if (part.type === 'tool-result') {
      toolResults.push({
        ...part,
        output: typeof part.output === 'string'
          ? part.output
          : part.output.filter(item => item.type === 'text').map(item => item.text).join(''),
      })
    }
    else if (part.type === 'text') {
      textParts.push(part.text)
    }
  }
  if (toolResults.length > 0 && textParts.length === 0)
    return { ...message, content: toolResults }
  if (toolResults.length > 0)
    return { ...message, content: [...textParts.map(text => ({ type: 'text' as const, text })), ...toolResults] }
  return { ...message, content: textParts.join('') }
}

function renderV1Entry(
  message: ProjectionEntry,
  protocol: GenerationRequest['protocol'],
  supportsContentArray: boolean,
): Message[] {
  const result: Message[] = []
  const role = message.role === 'context' || message.role === 'event' || message.role === 'summary' ? 'user' : message.role
  let userParts: UserMessageContent[] = []
  let assistantParts: AssistantMessageContent[] = []
  let toolResults: ToolResultPart[] = []

  function flushToolResults() {
    if (toolResults.length === 0)
      return
    result.push({ role: 'user', content: toolResults })
    toolResults = []
  }

  function flush() {
    flushToolResults()
    if (role === 'assistant') {
      if (assistantParts.length > 0) {
        const content = assistantParts.every(part => part.type === 'text')
          ? assistantParts.map(part => part.type === 'text' ? part.text : '').join('')
          : assistantParts
        result.push({ role: 'assistant', content })
      }
    }
    else if (userParts.length > 0) {
      if (role === 'tool')
        throw new Error('Tool messages require a correlated tool result')
      if (role === 'system' || role === 'developer') {
        if (userParts.some(part => part.type !== 'text'))
          throw new Error(`${role} messages require text content`)
        // xsAI v1 has no developer role. Every wire takes system, and OpenAI reads system as developer on reasoning models.
        result.push({ role: 'system', content: userParts.map(part => part.type === 'text' ? part.text : '').join('') })
      }
      else {
        const content = !supportsContentArray || userParts.every(part => part.type === 'text')
          ? userParts.map(part => part.type === 'text' ? part.text : '').join('')
          : userParts
        result.push({ role: 'user', content })
      }
    }
    userParts = []
    assistantParts = []
  }

  for (const segment of message.segments) {
    if (segment.type === 'tool-result') {
      if (userParts.length > 0 || assistantParts.length > 0)
        flush()
      toolResults.push({
        type: 'tool-result',
        callId: segment.callId,
        output: toV1ToolResultOutput(segment.content, protocol, supportsContentArray),
      })
    }
    else if (segment.type === 'tool-call') {
      if (role !== 'assistant')
        throw new Error('Only assistant messages can invoke tools')
      flushToolResults()
      assistantParts.push({
        type: 'tool-call',
        callId: segment.callId,
        name: segment.name,
        arguments: segment.arguments,
      })
    }
    else {
      flushToolResults()
      if (role === 'assistant') {
        if (segment.type === 'refusal') {
          assistantParts.push(supportsContentArray
            ? { type: 'refusal', refusal: segment.text }
            : { type: 'text', text: segment.text })
        }
        else {
          assistantParts.push({ type: 'text', text: renderSegmentText(segment) })
        }
      }
      else {
        const part = toV1UserPart(segment, protocol, supportsContentArray)
        if (part)
          userParts.push(part)
      }
    }
  }
  flush()
  return result
}

/** Copies the native messages of a round without the calls that have no result. */
function omitUnresolvedCalls(messages: Message[], round: GenerationRound): Message[] {
  const unresolved = new Set(round.toolInvocations.filter(call => !isSettled(call)).map(call => call.callId))
  if (unresolved.size === 0)
    return messages

  return messages.flatMap((message): Message[] => {
    if (message.role !== 'assistant' || typeof message.content === 'string')
      return [message]

    const content: AssistantMessageContent[] = []
    // The Responses API rejects a reasoning item without the output item that follows it.
    // Reasoning waits here until a kept part follows it. If only omitted calls follow it, it is omitted too.
    let reasoning: AssistantMessageContent[] = []
    let omittedCall = false
    for (const part of message.content) {
      if (part.type === 'tool-call' && unresolved.has(part.callId)) {
        omittedCall = true
        continue
      }
      // Without its call, a message with empty text has no content, and some providers reject it.
      if (part.type === 'text' && !part.text)
        continue
      if (part.type === 'reasoning') {
        reasoning = omittedCall ? [part] : [...reasoning, part]
      }
      else {
        content.push(...reasoning, part)
        reasoning = []
      }
      omittedCall = false
    }
    return content.length > 0 ? [{ ...message, content }] : []
  })
}

/**
 * Projects an AIRI {@link Conversation} into xsAI v1 {@link Message} input.
 * Replays v2 native continuations only when both protocol and scope match.
 * Both paths omit the tool calls that have no result.
 */
export function conversationToV1Messages(
  conversation: Conversation,
  options: {
    protocol: GenerationRequest['protocol']
    supportsContentArray?: boolean
    scope?: string
  },
): Message[] {
  const supportsContentArray = options.supportsContentArray ?? true
  return conversation.turns.flatMap((turn) => {
    if (turn.type !== 'assistant')
      return renderV1Entry(projectInput(turn), options.protocol, supportsContentArray)
    const messages = turn.rounds.flatMap((round) => {
      const continuation = round.continuation
      // TODO: Remove v0 continuation fallback once stored histories have migrated.
      if (options.scope && continuation?.version === 2 && continuation.protocol === options.protocol && continuation.scope === options.scope) {
        if (!Array.isArray(continuation.data))
          throw new Error(`${options.protocol} continuation must contain a message array`)
        const native = omitUnresolvedCalls(continuation.data, round)
        return supportsContentArray
          ? native
          : native.map(flattenV1Message)
      }
      return projectRound(round).flatMap(entry => renderV1Entry(entry, options.protocol, supportsContentArray))
    })
    const stopReason = projectStopReason(turn)
    return stopReason ? [...messages, ...renderV1Entry(stopReason, options.protocol, supportsContentArray)] : messages
  })
}

function toResponsesWireInput(messages: Message[]): unknown[] {
  return messages.flatMap((message) => {
    if (message.role === 'system') {
      return [{
        type: 'message',
        role: 'system',
        content: typeof message.content === 'string'
          ? message.content
          : message.content.map(part => ({ type: 'input_text', text: part.text })),
      }]
    }
    if (message.role === 'user') {
      if (typeof message.content === 'string')
        return [{ type: 'message', role: 'user', content: message.content }]
      const items: unknown[] = []
      let content: unknown[] = []
      const flush = () => {
        if (content.length === 0)
          return
        items.push({ type: 'message', role: 'user', content })
        content = []
      }
      for (const part of message.content) {
        if (part.type === 'tool-result') {
          flush()
          items.push({
            type: 'function_call_output',
            call_id: part.callId,
            output: Array.isArray(part.output)
              ? part.output.map(item => item.type === 'image'
                  ? { type: 'input_image', image_url: String(item.data), ...(item.detail ? { detail: item.detail } : {}) }
                  : { type: 'input_text', text: item.text })
              : part.output,
          })
        }
        else if (part.type === 'image') {
          content.push({ type: 'input_image', image_url: String(part.data), ...(part.detail ? { detail: part.detail } : {}) })
        }
        else if (part.type === 'audio') {
          content.push({ type: 'input_audio', audio_url: String(part.data) })
        }
        else if (part.type === 'file') {
          const data = String(part.data)
          const protocol = URL.parse(data)?.protocol
          content.push(protocol === 'http:' || protocol === 'https:'
            ? { type: 'input_file', file_url: data, ...(part.filename ? { filename: part.filename } : {}), ...(part.detail ? { detail: part.detail } : {}) }
            : { type: 'input_file', file_data: data, ...(part.filename ? { filename: part.filename } : {}), ...(part.detail ? { detail: part.detail } : {}) })
        }
        else {
          content.push({ type: 'input_text', text: part.text })
        }
      }
      flush()
      return items
    }
    if (typeof message.content === 'string')
      return [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.content }] }]
    const items: unknown[] = []
    let content: unknown[] = []
    const flush = () => {
      if (content.length === 0)
        return
      items.push({ type: 'message', role: 'assistant', content })
      content = []
    }
    for (const part of message.content) {
      if (part.type === 'provider') {
        flush()
        items.push(part.value)
      }
      else if (part.type === 'reasoning') {
        flush()
        const summary = part.content.filter(item => item.type === 'summary').map(item => ({ type: 'summary_text', text: item.text }))
        const { encryptedContent, itemId } = part.providerMetadata?.responses ?? {}
        items.push({ type: 'reasoning', ...(itemId ? { id: itemId } : {}), summary, ...(encryptedContent !== undefined ? { encrypted_content: encryptedContent } : {}) })
      }
      else if (part.type === 'tool-call') {
        flush()
        const itemId = part.providerMetadata?.responses?.itemId
        items.push({ type: 'function_call', ...(itemId ? { id: itemId } : {}), call_id: part.callId, name: part.name, arguments: part.arguments })
      }
      else if (part.type === 'refusal') {
        content.push({ type: 'refusal', refusal: part.refusal })
      }
      else {
        const citations = part.providerMetadata?.responses?.citations
        content.push({ type: 'output_text', text: part.text, ...(citations ? { annotations: citations } : {}) })
      }
    }
    flush()
    return items
  })
}

/** Builds a Responses-shaped request projection for token counting and context budget measurement. */
export function toResponsesProjectedRequest(input: {
  messages: Message[]
  tools?: Tool[]
  webSearch?: boolean
  toolChoice?: ToolChoice
  reasoningEffort?: string
}) {
  const wireTools: unknown[] = [
    ...(input.webSearch ? [{ type: 'web_search' }] : []),
    ...(input.tools?.map(tool => ({
      type: 'function' as const,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      name: tool.name,
      parameters: tool.inputSchema.schema,
      strict: tool.strict ?? false,
    })) ?? []),
  ]
  return {
    input: toResponsesWireInput(input.messages),
    ...(input.reasoningEffort !== undefined ? { reasoning: { effort: input.reasoningEffort } } : {}),
    ...(input.toolChoice !== undefined
      ? { tool_choice: typeof input.toolChoice === 'string' ? input.toolChoice : { type: 'function', name: input.toolChoice.name } }
      : {}),
    ...(wireTools.length > 0 ? { tools: wireTools } : {}),
  }
}
