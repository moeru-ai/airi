import type { ChatHistoryItem } from '@proj-airi/core-agent'

/** Only the owner's content can carry the source identity. Other fields can contain copies. */
export interface MessageText {
  kind: 'message' | 'tool' | 'owner' | 'media'
  text: string
  part?: number
  approval?: boolean
  custom?: boolean
  ids?: string[]
  description?: string
  body?: string
}

type TextVisitor = (field: MessageText) => string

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

function rewriteArray(input: unknown[], change: (item: unknown, index: number) => unknown) {
  const next = input.map(change)
  return next.some((item, index) => item !== input[index]) ? next : input
}

const toolFields = new Set(['toolInvocations', 'modelDecisions', 'tool_calls', 'toolCall', 'tool_results', 'execution', 'questions', 'answers'])
const textFields = new Set([
  'content',
  'text',
  'reasoning',
  'reasoning_content',
  'refusal',
  'speech',
  'audioTranscripts',
  'transcript',
  'question',
  'questions',
  'label',
  'description',
  'answers',
  'header',
  'query',
  'body',
  'before',
  'quote',
  'requestQuote',
  'call_summary',
  'summary',
  'note',
  'feedback',
  'problems',
  'message',
  'result',
  'output',
])

/** Memory writes omit the ID for a new entry. An approval row can also omit the repeated body. */
function receipt(value: Record<string, unknown>, row: boolean) {
  const description = row ? value.text : value.description
  const body = row ? value.body ?? description : value.body
  const ids = typeof value.id === 'string' ? [value.id] : undefined
  return {
    ids: Array.isArray(value.ids) ? value.ids.filter((id): id is string => typeof id === 'string') : ids,
    description: typeof description === 'string' ? description : undefined,
    body: typeof body === 'string' ? body : undefined,
  }
}

/** Custom result schemas can contain prose under arbitrary keys. Their values need an owner's selection. */
function rewritePayload(value: unknown, key: string, visit: TextVisitor, approval = false, custom = false): unknown {
  if (typeof value === 'string') {
    if (custom && !/(?:^|_)(?:ids?|key|status|name|type|kind|data|url|uri|mime_type)$|(?:Ids?|Key|Url|Uri|_ids?)$/u.test(key))
      return visit({ text: value, kind: 'tool', custom: true })
    return textFields.has(key) ? visit({ text: value, kind: 'tool' }) : value
  }
  if (Array.isArray(value))
    return rewriteArray(value, item => rewritePayload(item, key, visit, approval, custom))
  if (!record(value))
    return value
  const row = approval && key === 'rows'
  return rewriteFields(value, (field, child) => {
    if (!custom && typeof child === 'string' && (['description', 'body', 'quote', 'requestQuote'].includes(field) || (row && field === 'text')))
      return visit({ kind: 'tool', text: child, approval: row, ...receipt(value, row) })
    const units = field === 'units' && (value.kind === 'memory-share' || value.kind === 'memory-change')
    return rewritePayload(child, field, visit, units || (approval && field === 'rows'), custom || field === 'structuredContent')
  })
}

/** Preserve JSON structure, native call IDs and every other entry of a batch. */
function rewriteToolText(text: string, visit: TextVisitor) {
  if (/^\s*[[{]/u.test(text)) {
    let payload: unknown
    try {
      payload = JSON.parse(text)
    }
    catch {
      return visit({ text, kind: 'tool' })
    }
    const next = rewritePayload(payload, 'result', visit)
    return next === payload ? text : JSON.stringify(next)
  }
  // The read tool writes one header per ID. A body can span several lines.
  if (/^\S+ \((?:yours|general)\): /mu.test(text)) {
    return text.split(/\n(?=\S+ \((?:yours|general)\): |No memory entry with id ")/u).map((line) => {
      const header = /^(\S+) \((?:yours|general)\): /u.exec(line)
      if (!header)
        return line
      return header[0] + visit({ kind: 'tool', text: line.slice(header[0].length), ids: [header[1]] })
    }).join('\n')
  }
  return visit({ text, kind: 'tool' })
}

/**
 * Projects display and replay copies without touching attachment bytes or card state.
 * An edited reply loses its native continuation because that payload can repeat the original words.
 */
export function mapMessageText(message: ChatHistoryItem, visit: TextVisitor): ChatHistoryItem {
  function project(key: string, value: unknown, kind: MessageText['kind'], part?: number): unknown {
    if (typeof value === 'string') {
      if (key === 'args' || key === 'arguments' || key === 'result' || (kind === 'tool' && textFields.has(key)))
        return rewriteToolText(value, visit)
      return textFields.has(key) ? visit({ text: value, kind, part }) : value
    }
    if (key === 'data' || key === 'state' || key === 'continuation')
      return value
    if (Array.isArray(value))
      return rewriteArray(value, (item, index) => project(key, item, kind, kind === 'owner' || kind === 'media' ? index : undefined))
    if (!record(value))
      return value
    const nested = value.role === 'tool' || value.type === 'tool-call-result' ? 'tool' : kind
    return rewriteFields(value, (field, child) => project(field, child, toolFields.has(field) ? 'tool' : nested, part))
  }

  const next = rewriteFields(message, (key, value) => {
    if (message.role === 'user' && key === 'content')
      return project(key, value, 'owner')
    if (key === 'audioTranscripts' || key === 'imageDescriptions')
      return project(key, value, 'media')
    return project(key, value, message.role === 'tool' || toolFields.has(key) ? 'tool' : 'message')
  })
  if (next !== message && next.role === 'assistant' && next.generationTranscript) {
    next.generationTranscript = {
      ...next.generationTranscript,
      rounds: next.generationTranscript.rounds.map(round => ({ ...round, continuation: undefined })),
    }
  }
  return next
}
