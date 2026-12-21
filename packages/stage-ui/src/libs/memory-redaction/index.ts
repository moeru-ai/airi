import type { ChatHistoryItem } from '@proj-airi/core-agent'

import type { MemoryMessageSession as MemoryChatSession } from '../../stores/chat/session-store'
import type { MemoryEntry, MemoryErasureItem, MemoryRange, MemoryRevision } from '../../types/memory'

import { mapMessageText } from './message-text'

export type { MemoryChatSession }

type Scope = Omit<MemoryChatSession, 'messages'>

const marker = '[…]'

function versions(entry: MemoryEntry): MemoryRevision[] {
  return entry.history ? [entry, ...entry.history] : [entry]
}

/** A clause boundary requires an owner selection. Commas inside a number are part of its value. */
export function includesMultipleFacts(text: string) {
  return /[，。！？!?；;\n]\s*\S|,(?!\d{3}\b)\s*\S|\.\s+\S|\s+(?:and|but)\s+|以及|而且|同时/iu.test(text)
}

/** Finds one literal occurrence in the exact source version the owner reviews. */
function uniqueRange(text: string, fragment?: string): MemoryRange | undefined {
  if (!fragment?.trim() || includesMultipleFacts(fragment))
    return
  const start = text.indexOf(fragment)
  if (start === -1 || start !== text.lastIndexOf(fragment))
    return
  return { start, end: start + fragment.length }
}

function terms(text: string) {
  const result = new Set<string>()
  for (const [word] of text.toLowerCase().matchAll(/\p{Script=Han}+|\p{L}{3,}/gu)) {
    if (!/\p{Script=Han}/u.test(word)) {
      if (!/^(?:the|and|this|that|for|was|has|will|from|are|your|about|have|with|user|their|they)$/u.test(word))
        result.add(word)
      continue
    }
    const chars = [...word]
    for (let i = 1; i < chars.length; i++)
      result.add(chars[i - 1] + chars[i])
  }
  return result
}

/** A lexical match can suggest a review. It never authorizes deletion. A shared amount alone is insufficient. */
function matcher(entry: MemoryEntry) {
  const values = versions(entry)
  const evidence = values.map(item => [item.body, item.description, item.source?.quote].join(' ')).join(' ')
  const words = terms(evidence)
  return (text: string, automatic = false) => {
    if (values.some(v => v.body.trim().length > 1 && /\p{L}/u.test(v.body) && text.includes(v.body)))
      return true
    if (!words.size)
      return false
    const shared = Array.from(terms(text)).filter(word => words.has(word))
    if (!automatic || shared.length !== 1)
      return shared.length > 0
    // One shared topic can suggest a review. For masking, also require a matching value or a Chinese currency phrase.
    const amount = /\d[\d,]*\s*元/u
    if (/\p{Script=Han}/u.test(shared[0]) && /[零一二三四五六七八九十百千万亿]+元/u.test(evidence) && amount.test(text))
      return true
    for (const [number] of evidence.replaceAll(',', '').matchAll(/\d{2,}/gu)) {
      if (text.replaceAll(',', '').match(/\d+/gu)?.includes(number))
        return true
    }
    return false
  }
}

/** Tests an unlinked note for the owner's optional review list. */
export function isMemoryCandidate(text: string, entry: MemoryEntry) {
  return !entry.erasurePending && matcher(entry)(text)
}

/** Limits discovery to the original task, or to ordinary chats of the card for a personal memory. */
export function inMemoryScope(session: Scope, entry: MemoryEntry) {
  if (entry.persona && session.persona !== entry.persona)
    return false
  const sources = versions(entry).flatMap(v => v.source ? [v.source] : [])
  if (session.task || sources.some(source => source.task) || !entry.persona)
    return sources.some(source => source.sessionId === session.sessionId && !!source.task === session.task)
  return true
}

function validBoundary(text: string, offset: number) {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length
    && (!(offset > 0) || !/[\uD800-\uDBFF]/u.test(text[offset - 1]) || !/[\uDC00-\uDFFF]/u.test(text[offset]))
}

function replaceRange(text: string, range: MemoryRange) {
  return text.slice(0, range.start) + marker + text.slice(range.end)
}

function selectedText(item: MemoryErasureItem, range?: MemoryRange) {
  if (!item.manual)
    return item.range ? replaceRange(item.text, item.range) : marker
  if (!range || !validBoundary(item.text, range.start) || !validBoundary(item.text, range.end)
    || range.start >= range.end || !item.text.slice(range.start, range.end).trim()
    || !(item.text.slice(0, range.start) + item.text.slice(range.end)).trim()) {
    throw new RangeError('Select a specific fragment of this message.')
  }
  return replaceRange(item.text, range)
}

function changedSession(session: MemoryChatSession, after: ChatHistoryItem[]) {
  return { sessionId: session.sessionId, persona: session.persona, task: session.task, before: session.messages, after }
}

// One reply can quote a receipt verbatim. Selecting its prose must not select its tool output.
function fieldKey(kind: string, linked: boolean, text: string, explicitId?: boolean) {
  return [kind, linked, Boolean(explicitId), text].join(':')
}

/**
 * A preview belongs to its input snapshot. The store compares preview tokens and
 * the session store checks the full original messages again before persistence.
 * Identical projections of one reply share a selection, including its wire transcript.
 */
export function planMemoryRedactions(entry: MemoryEntry, sessions: readonly MemoryChatSession[], expanded: boolean) {
  const targets: MemoryErasureItem[] = []
  const candidates: MemoryErasureItem[] = []
  const matches = matcher(entry)
  const revisions = versions(entry)
  const changes: Array<(selected: Set<string>, ranges?: Record<string, MemoryRange>) => ReturnType<typeof changedSession> | undefined> = []
  for (const session of sessions) {
    const scoped = inMemoryScope(session, entry)
    if (!expanded && !scoped && entry.persona)
      continue
    const edits = new Map<number, Map<string, MemoryErasureItem>>()
    for (const [index, message] of session.messages.entries()) {
      const source = scoped && message.role === 'user' && message.id
        ? revisions.find(v => v.source?.sessionId === session.sessionId && v.source.messageId === message.id)
        : undefined
      const fields = new Map<string, MemoryErasureItem>()
      mapMessageText(message, entry, (text, kind, linked, explicitId) => {
        // All cards can read a general memory. Only its exact tool IDs cross the search boundary.
        const generalReceipt = !entry.persona && linked && explicitId
        if (!scoped && !expanded && !generalReceipt)
          return text
        const field = fieldKey(kind, linked, text, explicitId)
        if (!text.trim() || fields.has(field))
          return text
        const bound = source && kind === 'message' && (entry.erasurePending || typeof message.content === 'string' || !source.source?.quote || text.includes(source.source.quote))
        const target = Boolean(bound || generalReceipt) || (scoped && linked)
        if (!target && (entry.erasurePending || !matches(text)))
          return text
        const item: MemoryErasureItem = {
          key: JSON.stringify(['chat', session.sessionId, message.id, index, fields.size]),
          kind,
          persona: session.persona,
          text,
        }
        if (!linked) {
          const range = bound && source
            ? uniqueRange(text, source.source?.quote ?? source.body)
            : revisions.map(v => uniqueRange(text, v.source?.quote) ?? uniqueRange(text, v.body)).find(Boolean)
          if (bound && entry.erasurePending)
            item.manual = true
          else if (range)
            item.range = range
          else if (includesMultipleFacts(text) || (bound && source?.source?.quote))
            item.manual = true
          if (item.manual && bound && source?.source)
            item.source = source.source
        }
        fields.set(field, item)
        if (target)
          targets.push(item)
        else
          candidates.push(item)
        return text
      })
      if (fields.size)
        edits.set(index, fields)
    }
    if (!edits.size)
      continue
    changes.push((selected, ranges) => {
      const after = session.messages.map((message, index) => {
        const fields = edits.get(index)
        if (!fields)
          return message
        return mapMessageText(message, entry, (text, kind, linked, explicitId) => {
          const item = fields.get(fieldKey(kind, linked, text, explicitId))
          if (!item || !selected.has(item.key))
            return text
          return selectedText(item, ranges?.[item.key])
        })
      })
      if (after.some((message, index) => message !== session.messages[index]))
        return changedSession(session, after)
    })
  }

  return {
    targets,
    candidates,
    /** An incoming erasure has no local selection. Leave ambiguous source text for the owner's review. */
    applyExact() {
      const selected = new Set(targets.filter(item => !item.manual).map(item => item.key))
      return changes.flatMap(change => change(selected) ?? [])
    },
    apply(selectedKeys: readonly string[], ranges?: Record<string, MemoryRange>) {
      const selected = new Set([...targets.map(target => target.key), ...selectedKeys])
      return changes.flatMap(change => change(selected, ranges) ?? [])
    },
  }
}

/**
 * Masks a request without rewriting stored history. An ambiguous source stays
 * out of the request until the owner restores it or confirms an exact deletion.
 */
export function maskMemoryMessages(messages: ChatHistoryItem[], session: Scope, disabled: readonly MemoryEntry[]) {
  let projected = messages
  for (const entry of disabled) {
    if (entry.persona && entry.persona !== session.persona)
      continue
    const scoped = inMemoryScope(session, entry)
    const revisions = versions(entry)
    const matches = matcher(entry)
    projected = projected.map((message) => {
      const source = message.id && revisions.find(v => v.source?.sessionId === session.sessionId && v.source.messageId === message.id)
      return mapMessageText(message, entry, (text, kind, linked) => {
        if (linked)
          return marker
        if (!scoped && entry.persona)
          return text
        if (source && kind === 'message') {
          if (entry.erasurePending)
            return marker
          const range = uniqueRange(text, source.source?.quote ?? source.body)
          return range ? replaceRange(text, range) : marker
        }
        let masked = text
        for (const revision of revisions) {
          for (const literal of [revision.source?.quote, revision.body]) {
            if (literal && literal.trim().length > 1 && /\p{L}/u.test(literal))
              masked = masked.replaceAll(literal, marker)
          }
        }
        if (masked === text && message.role === 'assistant' && matches(text, true))
          return marker
        return masked
      })
    })
  }
  return projected.some((message, index) => messages[index] !== message) ? projected : messages
}
