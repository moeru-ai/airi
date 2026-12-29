import type { ChatHistoryItem } from '@proj-airi/core-agent'

import type { MemoryRedaction } from '../../database/repos/chat-sessions.repo'
import type { MemoryMessageSession as MemoryChatSession } from '../../stores/chat/session-store'
import type { MemoryEntry, MemoryErasureItem, MemoryRange, MemoryRevision, MemorySource } from '../../types/memory'
import type { MessageText } from './message-text'

import { mapMessageText, unrelatedCallsByMessage } from './message-text'

export type { MemoryChatSession }

type Scope = Omit<MemoryChatSession, 'messages'>

const marker = '[…]'

function revisionSources(entry: MemoryEntry) {
  const revisions: MemoryRevision[] = [entry, ...entry.history ?? []]
  const sources = revisions.flatMap(({ body, source, requestSource }) =>
    [source, requestSource].flatMap(origin => origin ? [{ source: origin, body }] : []))
  return { revisions, sources }
}

/** A clause boundary requires an owner selection. Commas inside a number are part of its value. */
export function includesMultipleFacts(text: string) {
  return /[，。、！？!?；;\n]\s*\S|,(?!\d{3}\b)\s*\S|\.\s+\S|\s+(?:and|but)\s+|\p{Script=Han}\s+\p{Script=Han}|以及|而且|同时/iu.test(text)
}

// Repeated text or a partial word requires the owner to choose a fragment.
function uniqueRange(text: string, body: string): MemoryRange | undefined {
  const fragment = body.trim()
  if (!/\p{L}/u.test(fragment) || !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(fragment) || includesMultipleFacts(fragment))
    return
  const start = text.indexOf(fragment)
  if (start === -1 || start !== text.lastIndexOf(fragment))
    return
  const end = start + fragment.length
  if ((start > 0 && /\w\w/u.test(text.slice(start - 1, start + 1))) || /\w\w/u.test(text.slice(end - 1, end + 1)))
    return
  return { start, end }
}

/** Store only a unique literal fact. A paraphrase retains the message ID for manual review. */
export function memorySourceQuote(text: string, body: string): string | undefined {
  const range = uniqueRange(text, body)
  return range && text.slice(range.start, range.end)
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
function matcher(values: MemoryRevision[]) {
  const evidence = values.map(item => [item.body, item.description, item.source?.quote, item.requestSource?.quote].join(' ')).join(' ')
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

/** An erased placeholder retains only source IDs. It cannot suggest further deletions. */
export function isMemoryCandidate(text: string, entry: MemoryEntry) {
  return !entry.erasurePending && matcher(revisionSources(entry).revisions)(text)
}

/** Limits discovery to the original task, or to ordinary chats of the card for a personal memory. */
export function inMemoryScope(session: Scope, entry: MemoryEntry) {
  if (entry.persona && session.persona !== entry.persona)
    return false
  const { sources } = revisionSources(entry)
  if (session.task || sources.some(({ source }) => source.task) || !entry.persona)
    return sources.some(({ source }) => source.sessionId === session.sessionId && !!source.task === session.task)
  return true
}

function validBoundary(text: string, offset: number) {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length
    && (!(offset > 0) || !/[\uD800-\uDBFF]/u.test(text[offset - 1]) || !/[\uDC00-\uDFFF]/u.test(text[offset]))
}

function selectedRange(item: MemoryErasureItem, range?: MemoryRange): MemoryRange {
  if (!item.manual)
    return item.range ?? { start: 0, end: item.text.length }
  if (!range || !validBoundary(item.text, range.start) || !validBoundary(item.text, range.end)
    || range.start >= range.end || !item.text.slice(range.start, range.end).trim()
    || (!item.allowWhole && !(item.text.slice(0, range.start) + item.text.slice(range.end)).trim())) {
    throw new RangeError('Select a specific fragment of this message.')
  }
  return range
}

function redact(text: string, ranges: MemoryRange[]) {
  let previous: MemoryRange | undefined
  for (const range of ranges.sort((a, b) => b.start - a.start)) {
    if (previous && range.end > previous.start) {
      if (previous.start === range.start && previous.end === range.end)
        continue
      throw new RangeError('Select separate fragments of this message.')
    }
    text = text.slice(0, range.start) + marker + text.slice(range.end)
    previous = range
  }
  return text
}

function evidenceFor(entry: MemoryEntry) {
  const { revisions, sources } = revisionSources(entry)
  const ids = new Set([entry.id, ...entry.mergedIds ?? []])
  const matches = matcher(revisions)
  const literals = revisions.flatMap(v => [v.body, v.description, v.source?.quote, v.requestSource?.quote])
    .filter((literal): literal is string => !!literal && [...literal.trim()].length > 1 && /\p{L}/u.test(literal))
    .sort((a, b) => b.length - a.length)
  return {
    entry,
    matches,
    revisions,
    literals,
    linked(field: MessageText) {
      if (field.ids?.length)
        return field.ids.every(id => ids.has(id))
      return revisions.some(v => v.body === field.body && v.description === field.description)
    },
    sourcesOf(session: Scope, message: ChatHistoryItem) {
      if (message.role !== 'user')
        return []
      return sources.filter(({ source }) => source.sessionId === session.sessionId
        && source.messageId === message.id && !!source.task === session.task)
    },
  }
}

interface FieldMatch {
  target: boolean
  range?: MemoryRange
  source?: MemorySource
  manual?: boolean
}

/** A stored quote can predate a correction or cover more than the fact. Both cases require review. */
function sourceRange(text: string, body: string, source: MemorySource) {
  if (source.quote !== undefined && source.quote !== body.trim())
    return
  return uniqueRange(text, body)
}

function ownerParts(message: ChatHistoryItem) {
  if (message.role !== 'user' || !Array.isArray(message.content))
    return []
  return message.content.flatMap(part => part.type === 'text' && part.text.trim() ? [part.text] : [])
}

function fieldMatches(field: MessageText, session: Scope, message: ChatHistoryItem, evidence: ReturnType<typeof evidenceFor>, scoped: boolean, expanded: boolean): FieldMatch[] {
  const { entry, revisions, matches } = evidence
  const { kind, text } = field
  if (evidence.linked(field) && (scoped || (!entry.persona && (field.ids?.length || field.approval))))
    return [{ target: true }]
  if (!scoped && !expanded)
    return []

  const bindings = scoped ? evidence.sourcesOf(session, message) : []
  if (kind === 'owner' && bindings.length) {
    const parts = ownerParts(message)
    return bindings.flatMap<FieldMatch>(({ source, body }) => {
      const range = entry.erasurePending ? undefined : sourceRange(text, body, source)
      if (parts.length > 1) {
        const possible = parts.filter(part => body && part.includes(body))
        if (possible.length !== 1)
          return [{ target: false, source, manual: true }]
        if (!text.includes(body))
          return []
      }
      return [{ target: true, range, source, manual: !range }]
    })
  }
  if (entry.erasurePending || !matches(text))
    return []

  // A new write has no ID. Only the exact description and body pair above identifies its row.
  const row = field.ids?.length || field.approval || (field.description !== undefined && field.body !== undefined)
  const copy = (kind === 'tool' && !field.custom && !row) || (kind === 'media' && bindings.length > 0)
  const ranges = revisions.flatMap(v => uniqueRange(text, v.body) ?? [])
  if (ranges.length)
    return ranges.map(range => ({ target: scoped && copy, range }))
  return [{ target: false, manual: kind !== 'message' || includesMultipleFacts(text) }]
}

/** A required edit takes precedence over optional suggestions that cover the same text. */
function distinctMatches(matches: Array<{ match: FieldMatch, id: string, index: number }>) {
  const required = matches.filter(({ match }) => match.target)
  const selected = required.length ? required : matches
  const unique = new Map<string, typeof selected[number]>()
  for (const item of selected) {
    const { range, manual } = item.match
    if (required.length && !range && !manual)
      return [item]
    if (range && selected.some(({ match }) => match.range
      && match.range.start <= range.start && match.range.end >= range.end
      && (match.range.start < range.start || match.range.end > range.end))) {
      continue
    }
    const key = JSON.stringify([range, manual, manual ? item.id : undefined])
    if (!unique.has(key))
      unique.set(key, item)
  }
  return [...unique.values()]
}

/** Keep only the message identities that still need a local selection after a remote erasure. */
export function pendingErasure(entry: MemoryEntry, plan: ReturnType<typeof planMemoryRedactions>): MemoryEntry | undefined {
  const sources = new Map<string, MemorySource>()
  for (const { manual, source } of [...plan.targets, ...plan.candidates]) {
    if (!manual || !source)
      continue
    const { sessionId, messageId, task } = source
    sources.set(JSON.stringify([sessionId, messageId, !!task]), { sessionId, messageId, task })
  }
  const [source, ...remaining] = sources.values()
  if (!source)
    return
  const blank = { body: '', description: '', updatedAt: Math.max(Date.now(), entry.updatedAt + 1) }
  return {
    ...blank,
    id: entry.id,
    persona: entry.persona,
    disabled: true,
    erasurePending: true,
    source,
    history: remaining.map(source => ({ ...blank, source })),
  }
}

/**
 * Group identical projections of each field, including the provider transcript.
 * Apply all selected fragments from right to left against the reviewed offsets.
 */
export function planMemoryRedactions(entry: MemoryEntry, sessions: readonly MemoryChatSession[], expanded: boolean, additional: readonly MemoryEntry[] = []) {
  const targets: MemoryErasureItem[] = []
  const candidates: MemoryErasureItem[] = []
  const facts = [entry, ...additional].map(evidenceFor)
  const changes: Array<(selected: Set<string>, ranges?: Record<string, MemoryRange>) => Required<MemoryRedaction> | undefined> = []
  for (const session of sessions) {
    const active = facts.map(fact => ({ fact, scoped: inMemoryScope(session, fact.entry) }))
      .filter(({ fact, scoped }) => expanded || scoped || !fact.entry.persona)
    if (!active.length)
      continue
    const calls = unrelatedCallsByMessage(session.messages)
    const edits = new Map<number, Map<string, MemoryErasureItem[]>>()
    for (const [index, message] of session.messages.entries()) {
      const fields = new Map<string, MemoryErasureItem[]>()
      let position = 0
      mapMessageText(message, (field) => {
        const fieldIndex = position++
        const key = JSON.stringify(field)
        const { text, kind } = field
        if (!text.trim() || fields.has(key))
          return text
        const items: MemoryErasureItem[] = []
        const matches = active.flatMap(({ fact, scoped }) => fieldMatches(field, session, message, fact, scoped, expanded)
          .map((match, index) => ({ match, id: fact.entry.id, index })))
        for (const { match, id, index: matchIndex } of distinctMatches(matches)) {
          const { range, target, source, manual } = match
          const item: MemoryErasureItem = {
            key: JSON.stringify(['chat', session.sessionId, message.id, index, fieldIndex, id, matchIndex]),
            kind: kind === 'tool' ? 'tool' : 'message',
            persona: session.persona,
            text,
            range,
          }
          if (manual) {
            item.manual = true
            item.source = source
            item.allowWhole = !includesMultipleFacts(text)
          }
          items.push(item)
          if (target)
            targets.push(item)
          else
            candidates.push(item)
        }
        if (items.length)
          fields.set(key, items)
        return text
      }, calls[index])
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
        return mapMessageText(message, (field) => {
          const items = fields.get(JSON.stringify(field))
          if (!items)
            return field.text
          return redact(field.text, items.filter(item => selected.has(item.key)).map(item => selectedRange(item, ranges?.[item.key])))
        }, calls[index])
      })
      if (after.some((message, index) => message !== session.messages[index]))
        return { sessionId: session.sessionId, persona: session.persona, task: session.task, before: session.messages, after }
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
 * A native model can read the original attachment even when its cached text has a redaction.
 * Replace that attachment on the request copy and keep the remaining cache indexes aligned.
 */
function projectMedia(message: ChatHistoryItem, pending: boolean, bound: boolean): ChatHistoryItem {
  if (message.role !== 'user' || !Array.isArray(message.content))
    return message
  const hideUncached = bound || message.content.some(part => part.type === 'text' && part.text.includes(marker))
  if (!hideUncached && !message.audioTranscripts?.length && !message.imageDescriptions?.length)
    return message
  const hiddenAudio = new Set<number>()
  const descriptions = new Map<number, string>()
  for (const { imageIndex, description } of message.imageDescriptions ?? []) {
    descriptions.set(imageIndex, description)
  }

  let audioIndex = 0
  let imageIndex = 0
  const keptImages = new Map<number, number>()
  const content = message.content.map((part) => {
    if (part.type === 'input_audio') {
      const index = audioIndex++
      const cached = message.audioTranscripts?.[index]
      const text = pending || (hideUncached && !cached?.trim()) ? marker : cached
      if (text?.includes(marker)) {
        hiddenAudio.add(index)
        return { type: 'text' as const, text }
      }
    }
    if (part.type === 'image_url') {
      const index = imageIndex++
      const cached = descriptions.get(index)
      const text = pending || (hideUncached && !cached?.trim()) ? marker : cached
      if (text?.includes(marker))
        return { type: 'text' as const, text }
      keptImages.set(index, keptImages.size)
    }
    return part
  })
  if (!hiddenAudio.size && keptImages.size === imageIndex)
    return message

  const projected = { ...message, content }
  if (hiddenAudio.size && message.audioTranscripts) {
    // A transcript can finish before an earlier one. Keep the gaps for recordings that are still pending.
    projected.audioTranscripts = message.audioTranscripts.slice()
    for (const index of [...hiddenAudio].reverse())
      projected.audioTranscripts.splice(index, 1)
  }
  if (keptImages.size !== imageIndex && message.imageDescriptions) {
    projected.imageDescriptions = message.imageDescriptions.flatMap((cached) => {
      const imageIndex = keptImages.get(cached.imageIndex)
      return imageIndex === undefined ? [] : [{ ...cached, imageIndex }]
    })
  }
  return projected
}

/**
 * Masks a request without rewriting stored history. An ambiguous source stays
 * out of the request until the owner restores it or confirms an exact deletion.
 */
export function maskMemoryMessages(messages: ChatHistoryItem[], session: Scope, disabled: readonly MemoryEntry[]) {
  let projected = messages
  const pendingMedia = new Set<number>()
  const boundMedia = new Set<number>()
  const calls = disabled.length ? unrelatedCallsByMessage(messages) : []
  for (const entry of disabled) {
    if (entry.persona && entry.persona !== session.persona)
      continue
    const scoped = inMemoryScope(session, entry)
    const evidence = evidenceFor(entry)
    projected = projected.map((message, index) => {
      const sources = evidence.sourcesOf(session, message)
      if (sources.length) {
        boundMedia.add(index)
        if (entry.erasurePending)
          pendingMedia.add(index)
      }
      const parts = sources.length ? ownerParts(message) : []
      return mapMessageText(message, (field) => {
        const { text, kind } = field
        if (evidence.linked(field))
          return marker
        if (!scoped && entry.persona)
          return text
        if (kind === 'media' && entry.erasurePending && sources.length)
          return marker
        if (kind === 'owner' && sources.length) {
          if (entry.erasurePending || sources.some(({ body, source }) => !sourceRange(text, body, source)
            && !parts.some(part => sourceRange(part, body, source)))) {
            return marker
          }
        }
        let masked = text
        for (const literal of evidence.literals)
          masked = masked.replaceAll(literal, marker)
        if (kind === 'tool' && text.trim().length > 1 && evidence.literals.some(literal => literal.toLowerCase().includes(text.trim().toLowerCase())))
          return marker
        if ((message.role === 'assistant' || kind === 'tool' || kind === 'media') && evidence.matches(masked, true))
          return marker
        return masked
      }, calls[index])
    })
  }
  projected = projected.map((message, index) => projectMedia(message, pendingMedia.has(index), boundMedia.has(index)))
  return projected.some((message, index) => messages[index] !== message) ? projected : messages
}
