import type { ChatHistoryItem } from '@proj-airi/core-agent'

import { isPlainObject } from 'es-toolkit'

import * as v from 'valibot'

import * as memoryTools from '../memory-tool-names'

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

// The chat stores tool arguments and results as strings. Only the memory tools' receipt
// formats can authorize deletion by ID. An arbitrary tool can reuse the same identifier.
const entrySchema = v.object({
  id: v.nullable(v.string()),
  description: v.optional(v.string()),
  body: v.optional(v.string()),
})
const revisionSchema = v.union([
  v.object({ id: v.string(), revision: v.number(), description: v.optional(v.string()), body: v.string() }),
  v.object({ id: v.string(), updatedAt: v.number(), description: v.string(), body: v.string() }),
])
const changeSchema = v.object({
  ids: v.pipe(v.array(v.string()), v.minLength(1)),
  description: v.string(),
  body: v.string(),
})
const approvalSchema = v.object({ text: v.string(), body: v.optional(v.string()) })
const receiptFields = new Set(['description', 'body', 'quote', 'requestQuote'])
const memoryNames = new Set<string>(Object.values(memoryTools))

/** Each assistant starts a new call namespace. Standalone results can follow it until the next turn. */
export function unrelatedCallsByMessage(messages: readonly ChatHistoryItem[]) {
  let calls: ReadonlySet<string> | undefined
  return messages.map((message) => {
    if (message.role === 'assistant')
      calls = unrelatedToolIds(message)
    else if (message.role !== 'tool')
      calls = undefined
    return calls
  })
}

// Never infer a memory identity from another tool's output, even if its JSON matches a memory receipt.
function unrelatedToolIds(message: Extract<ChatHistoryItem, { role: 'assistant' }>) {
  const ids = new Set<string>()
  for (const call of message.tool_calls ?? []) {
    if (!memoryNames.has(call.function.name))
      ids.add(call.id)
  }
  for (const item of message.providerTranscript ?? []) {
    if (item.role !== 'assistant')
      continue
    for (const call of item.tool_calls ?? []) {
      if (!memoryNames.has(call.function.name))
        ids.add(call.id)
    }
  }
  for (const slice of message.slices) {
    if (slice.type === 'tool-call' && !memoryNames.has(slice.toolCall.toolName))
      ids.add(slice.toolCall.toolCallId)
  }
  for (const round of message.generationTranscript?.rounds ?? []) {
    for (const call of [...round.modelDecisions ?? [], ...round.toolInvocations]) {
      if (!memoryNames.has(call.name))
        ids.add(call.callId)
    }
    if (round.continuation?.version !== 2)
      continue
    for (const item of round.continuation.data) {
      if (item.role !== 'assistant' || typeof item.content === 'string')
        continue
      for (const part of item.content) {
        if (part.type === 'tool-call' && !memoryNames.has(part.name))
          ids.add(part.callId)
      }
    }
  }
  return ids
}

type PayloadSection = 'payload' | 'entries' | 'changes' | 'units' | 'rows' | 'custom' | 'nested' | 'externalPayload'
type Section = MessageText['kind'] | PayloadSection | 'external'

// Only serialized tool text enters these sections. Attachment data and card state stay outside them.
function isPayload(section: Section | 'root'): section is PayloadSection {
  return section !== 'root' && section !== 'message' && section !== 'tool' && section !== 'media' && section !== 'owner' && section !== 'external'
}

function memoryReceipt(section: Section | 'root', value: object) {
  if (section === 'rows' && v.is(approvalSchema, value)) {
    // Approval cards omit a body identical to the title.
    return { approval: true, description: value.text, body: value.body ?? value.text }
  }
  if (section === 'changes' && v.is(changeSchema, value))
    return { ids: value.ids, description: value.description, body: value.body }
  // The history tool returns one revision. Search and write use an entries array.
  if ((section === 'entries' && v.is(entrySchema, value)) || (section === 'payload' && v.is(revisionSchema, value))) {
    return { ids: value.id === null ? undefined : [value.id], description: value.description, body: value.body }
  }
}

function childSection(parent: Section | 'root', node: object, field: string): Section {
  if (field === 'structuredContent' || parent === 'custom')
    return 'custom'
  if (parent === 'external' || parent === 'externalPayload')
    return parent
  if (isPayload(parent)) {
    if (parent === 'payload' && (field === 'entries' || field === 'changes'))
      return field
    if (field === 'units' && 'kind' in node && (node.kind === 'memory-share' || node.kind === 'memory-change'))
      return 'units'
    return parent === 'units' && field === 'rows' ? 'rows' : 'nested'
  }
  if (parent === 'root') {
    if (field === 'content' && 'role' in node && node.role === 'user')
      return 'owner'
    if (field === 'audioTranscripts' || field === 'imageDescriptions')
      return 'media'
  }
  if (toolFields.has(field) || ('role' in node && node.role === 'tool') || ('type' in node && (node.type === 'tool-call-result' || node.type === 'tool-result')))
    return 'tool'
  return parent === 'root' ? 'message' : parent
}

const protocolField = /(?:^|_)(?:ids?|key|status|name|type|kind|data|url|uri|mime_type)$|(?:Ids?|Key|Url|Uri|_ids?)$/u

/**
 * Visit display and replay copies in the same order for preview and confirmation.
 * Clone only changed branches so an untouched request retains its native continuation.
 */
export function mapMessageText(message: ChatHistoryItem, visit: TextVisitor, unrelated?: ReadonlySet<string>): ChatHistoryItem {
  function project<T extends object>(node: T, section: Section | 'root', part?: number): T {
    if (unrelated?.size && !isPayload(section)) {
      let id: unknown
      if ('tool_call_id' in node)
        id = node.tool_call_id
      else if ('callId' in node)
        id = node.callId
      else if ('toolCallId' in node)
        id = node.toolCallId
      else if ('id' in node && (section === 'tool' || ('type' in node && node.type === 'tool-call-result')))
        id = node.id
      if (typeof id === 'string' && unrelated.has(id))
        section = 'external'
    }
    const receipt = memoryReceipt(section, node)
    let output = node
    for (const [field, value] of Object.entries(node)) {
      if (!isPayload(section) && (field === 'data' || field === 'state' || field === 'continuation'))
        continue
      const next = typeof value === 'string' && receipt && (receiptFields.has(field) || (section === 'rows' && field === 'text'))
        ? visit({ kind: 'tool', text: value, ...receipt })
        : projectValue(value, field, childSection(section, node, field), part)
      if (next !== value) {
        if (output === node)
          output = { ...node }
        Reflect.set(output, field, next)
      }
    }
    return output
  }

  function projectValue(value: unknown, field: string, section: Section, part?: number): unknown {
    if (Array.isArray(value)) {
      const next = value.map((item, index) => projectValue(item, field, section, section === 'owner' || section === 'media' ? index : part))
      return next.some((item, index) => item !== value[index]) ? next : value
    }
    if (isPlainObject(value))
      return project(value, section, part)
    if (typeof value !== 'string')
      return value
    if (section === 'custom')
      return protocolField.test(field) ? value : visit({ kind: 'tool', text: value, custom: true })
    if (isPayload(section)) {
      if (!textFields.has(field))
        return value
      // An unrecognized row lacks a verified memory identity. Offer a review instead of erasing a partial match.
      return visit({ kind: 'tool', text: value, custom: receiptFields.has(field) || undefined })
    }
    if (section === 'external')
      return field === 'args' || field === 'arguments' || textFields.has(field) ? rewriteToolText(value, true) : value
    if (field === 'args' || field === 'arguments' || field === 'result' || (section === 'tool' && textFields.has(field)))
      return rewriteToolText(value, false)
    return textFields.has(field) ? visit({ kind: section, text: value, part }) : value
  }

  function rewriteToolText(text: string, external: boolean) {
    if (/^\s*[[{]/u.test(text)) {
      let payload: unknown
      try {
        payload = JSON.parse(text)
      }
      catch {
        return visit({ text, kind: 'tool' })
      }
      const next = projectValue(payload, 'result', external ? 'externalPayload' : 'payload')
      return next === payload ? text : JSON.stringify(next)
    }
    // The read tool writes one header per ID. A body can span several lines.
    if (!external && /^\S+ \((?:yours|general)\): /mu.test(text)) {
      return text.split(/\n(?=\S+ \((?:yours|general)\): |No memory entry with id ")/u).map((line) => {
        const header = /^(\S+) \((?:yours|general)\): /u.exec(line)
        if (!header)
          return line
        return header[0] + visit({ kind: 'tool', text: line.slice(header[0].length), ids: [header[1]] })
      }).join('\n')
    }
    return visit({ text, kind: 'tool' })
  }

  const next = project(message, 'root')
  if (next.role !== 'assistant' || message.role !== 'assistant')
    return next
  if (next.slices !== message.slices) {
    // A card can render the original text from its program or state. Keep only the reviewed text.
    next.slices = next.slices.map((slice, index) => {
      if ((slice.type === 'card' || slice.type === 'part') && slice !== message.slices[index])
        return { type: 'text', text: slice.text }
      return slice
    })
  }
  if (!next.generationTranscript)
    return next
  // Native reasoning can lack a portable copy. Check its readable fields, but never
  // send a modified provider payload. Fall back to the portable content of that round.
  const transcript = next.generationTranscript
  const rounds = transcript.rounds.map((round) => {
    const native = round.continuation
    if (!native)
      return round
    const affected = native.version === 2 && projectValue(native.data, 'content', 'message') !== native.data
    return affected || next !== message ? { ...round, continuation: undefined } : round
  })
  if (rounds.every((round, i) => round === transcript.rounds[i]))
    return next
  return { ...next, generationTranscript: { ...transcript, rounds } }
}
