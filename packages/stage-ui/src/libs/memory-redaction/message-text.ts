import type { ChatHistoryItem } from '@proj-airi/core-agent'

import type { MemoryEntry } from '../../types/memory'

type TextVisitor = (text: string, kind: 'message' | 'tool', linked: boolean, explicitId?: boolean) => string

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function rewriteFields<T extends object>(input: T, change: (key: string, value: unknown) => unknown): T {
  let output = input
  for (const [key, value] of Object.entries(input)) {
    const next = change(key, value)
    if (next !== value) {
      if (output === input)
        output = { ...input }
      Object.assign(output, { [key]: next })
    }
  }
  return output
}

function rewriteArray(input: unknown[], change: (item: unknown) => unknown) {
  const next = input.map(change)
  return next.some((item, index) => item !== input[index]) ? next : input
}

/** New entries have a null ID in write arguments. Match their original content as a pair. */
function belongsTo(value: Record<string, unknown>, entry: MemoryEntry) {
  if (typeof value.id === 'string')
    return value.id === entry.id
  if (Array.isArray(value.ids))
    return value.ids.includes(entry.id)
  const same = (version: Pick<MemoryEntry, 'description' | 'body'>) =>
    version.description === value.description && version.body === value.body
  return same(entry) || entry.history?.some(same) === true
}

function rewritePayload(value: unknown, entry: MemoryEntry, visit: TextVisitor): unknown {
  if (Array.isArray(value))
    return rewriteArray(value, item => rewritePayload(item, entry, visit))
  if (!record(value))
    return value
  if (typeof value.description === 'string' || typeof value.body === 'string') {
    if (!belongsTo(value, entry))
      return value
    return rewriteFields(value, (key, field) =>
      typeof field === 'string' && ['description', 'body', 'quote'].includes(key)
        ? visit(field, 'tool', true, typeof value.id === 'string' || Array.isArray(value.ids))
        : field)
  }
  return rewriteFields(value, (key, field) =>
    ['entries', 'changes', 'results'].includes(key) ? rewritePayload(field, entry, visit) : field)
}

/** Preserve JSON structure, native call IDs and every other entry of a batch. */
function rewriteToolText(text: string, entry: MemoryEntry, visit: TextVisitor) {
  if (/^\s*[[{]/u.test(text)) {
    let payload: unknown
    try {
      payload = JSON.parse(text)
    }
    catch {
      return text
    }
    const next = rewritePayload(payload, entry, visit)
    return next === payload ? text : JSON.stringify(next)
  }
  // The read tool writes one header per ID. A body can span several lines.
  if (/^\S+ \((?:yours|general)\): /mu.test(text)) {
    return text.split(/\n(?=\S+ \((?:yours|general)\): |No memory entry with id ")/u).map((line) => {
      const header = /^\S+ \((?:yours|general)\): /u.exec(line)
      if (!header || !line.startsWith(`${entry.id} (`))
        return line
      return header[0] + visit(line.slice(header[0].length), 'tool', true, true)
    }).join('\n')
  }
  return visit(text, 'tool', false)
}

const toolFields = new Set(['toolInvocations', 'modelDecisions', 'tool_calls', 'toolCall', 'tool_results', 'execution'])
const textFields = new Set(['content', 'text', 'reasoning', 'reasoning_content', 'refusal', 'speech', 'audioTranscripts', 'question', 'label', 'description', 'answers'])

/**
 * Projects text in both display and replay copies of a message. Leaves attachment bytes,
 * identifiers and opaque application state untouched. A changed reply loses its native
 * continuation because replaying that opaque payload would bring back the original words.
 */
export function mapMessageText(message: ChatHistoryItem, entry: MemoryEntry, visit: TextVisitor): ChatHistoryItem {
  function project(key: string, value: unknown, tool: boolean): unknown {
    if (typeof value === 'string') {
      if (key === 'args' || key === 'arguments' || key === 'result' || (tool && textFields.has(key)))
        return rewriteToolText(value, entry, visit)
      return textFields.has(key) ? visit(value, 'message', false) : value
    }
    if (key === 'data' || key === 'state' || key === 'continuation')
      return value
    if (Array.isArray(value))
      return rewriteArray(value, item => project(key, item, tool))
    if (!record(value))
      return value
    const nested = tool || value.role === 'tool' || value.type === 'tool-call-result'
    return rewriteFields(value, (field, child) => project(field, child, nested || toolFields.has(field)))
  }

  const next = rewriteFields(message, (key, value) => project(key, value, message.role === 'tool' || toolFields.has(key)))
  if (next !== message && next.role === 'assistant' && next.generationTranscript) {
    next.generationTranscript = {
      ...next.generationTranscript,
      rounds: next.generationTranscript.rounds.map(round => ({ ...round, continuation: undefined })),
    }
  }
  return next
}
