import type { TextEvent, ToolResultPartContent } from '@xsai/text'
import type { ResponsesAnnotation } from '@xsai/text-responses'

import type { Citation } from '../messages/types'
import type { CommonContentPart } from '../types/chat'
import type { StreamEvent } from '../types/llm'

type WebSearchStatus = 'in_progress' | 'searching' | 'completed' | 'failed'

function readResponsesCitations(annotations?: ResponsesAnnotation[]): Citation[] | undefined {
  if (!annotations?.length)
    return undefined

  const citations = annotations.flatMap((entry): Citation[] => {
    if (entry.type !== 'url_citation')
      return []
    return [{
      url: entry.url,
      title: entry.title,
      startIndex: entry.start_index,
      endIndex: entry.end_index,
    }]
  })

  return citations.length > 0 ? citations : undefined
}

function toCommonContentParts(output: ToolResultPartContent[]): CommonContentPart[] {
  return output.map((part) => {
    if (part.type === 'image') {
      return {
        type: 'image_url',
        image_url: {
          url: String(part.data),
          ...(part.detail ? { detail: part.detail } : {}),
        },
      }
    }
    return { type: 'text', text: part.text }
  })
}

function readWebSearchRawEvent(detail: unknown): StreamEvent | null {
  if (!detail || typeof detail !== 'object')
    return null
  const record = detail as {
    type?: unknown
    item?: { type?: unknown, id?: unknown, status?: unknown }
  }
  if (record.type !== 'response.output_item.added' && record.type !== 'response.output_item.done')
    return null
  if (record.item?.type !== 'web_search_call' || typeof record.item.id !== 'string' || typeof record.item.status !== 'string')
    return null
  return {
    type: 'search',
    id: record.item.id,
    status: record.item.status as WebSearchStatus,
  }
}

/**
 * Maps xsAI v1 {@link TextEvent} values onto the AIRI {@link StreamEvent} contract.
 */
export function toAiriStreamEvent(event: TextEvent): StreamEvent | null {
  switch (event.type) {
    case 'text.delta':
      return { type: 'text-delta', text: event.delta }
    case 'reasoning.delta':
      return { type: 'reasoning-delta', text: event.delta }
    case 'content.start': {
      if (event.contentType !== 'tool-call')
        return null
      const meta = event as { callId?: string, name?: string }
      return {
        type: 'tool-call-start',
        toolCallId: meta.callId ?? '',
        toolName: meta.name ?? '',
      }
    }
    case 'content.end': {
      const { content } = event
      if (content.type === 'tool-call') {
        return {
          type: 'tool-call',
          toolCallType: 'function',
          toolCallId: content.callId,
          toolName: content.name,
          args: content.arguments,
        }
      }
      if (content.type === 'tool-result') {
        if (content.isError === true) {
          return {
            type: 'tool-error',
            toolCallId: content.callId,
            result: typeof content.output === 'string' ? content.output : JSON.stringify(content.output),
            isError: true,
          }
        }
        return {
          type: 'tool-result',
          toolCallId: content.callId,
          result: typeof content.output === 'string'
            ? content.output
            : toCommonContentParts(content.output),
        }
      }
      if (content.type === 'text') {
        const citations = readResponsesCitations(content.providerMetadata?.responses?.citations)
        if (citations)
          return { type: 'citations', citations }
      }
      return null
    }
    case 'raw':
      return readWebSearchRawEvent(event.detail)
    case 'step.end':
      if (event.status === 'failed')
        return { type: 'error', error: event.error }
      return null
    case 'step.start':
    case 'refusal.delta':
    case 'tool-call.delta':
      return null
  }
}

/**
 * Stateful mapper that emits `tool-call-start` once per tool call index as soon as
 * the call id and tool name become available on `content.start` or the first `tool-call.delta`.
 */
export function createAiriStreamEventMapper() {
  const startedToolCalls = new Set<number>()

  return (event: TextEvent): StreamEvent | null => {
    if (event.type === 'step.start') {
      startedToolCalls.clear()
      return null
    }
    if (event.type === 'content.start' && event.contentType === 'tool-call') {
      const meta = event as { callId?: string, name?: string }
      if (!meta.callId && !meta.name)
        return null
      startedToolCalls.add(event.index)
      return {
        type: 'tool-call-start',
        toolCallId: meta.callId ?? '',
        toolName: meta.name ?? '',
      }
    }
    if (event.type === 'tool-call.delta') {
      if (!event.name || startedToolCalls.has(event.index))
        return null
      startedToolCalls.add(event.index)
      return {
        type: 'tool-call-start',
        toolCallId: event.callId,
        toolName: event.name,
      }
    }
    return toAiriStreamEvent(event)
  }
}
