import type { ChatHistoryItem } from '../../types/chat'
import type { MemoryEntry, MemoryWrite } from '../../types/memory'

import { extractMessageText } from '../chat-sync/wire-message'

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

// Only recognize explicit edits. The model handles other languages and ordinary statements of durable facts.
const change = /改[到成为至]|更正为|推迟到|提前到|\b(?:change|move|reschedule|update|switch)\s+(\S+(?:\s+\S+){0,23}?)\s+to\b/iu
const cancellation = /^(?:算了|不用改|别改|不要改|不改了|取消|跳过|never mind\b|cancel\b|skip\b|don['’]t change\b)/iu
const conditional = /如果|假设|要是|\b(?:if|suppose|imagine)\b/iu
const multiple = /都$|\bboth\b/iu
const both = /^(?:两个都改|两项都改|both(?: of them)?)[。.!！]?$/iu
const common = /^(?:the|it|that|this|both|one|just|only|please|to|or|and|my|改到|只改|还是|两项|两个|那个|这个)$/iu

/** Match literal subject words. A date, the model's proposed body, or an arbitrary first result cannot select a record. */
function namedEntries(entries: readonly MemoryEntry[], subject: string) {
  const terms = new Set<string>()
  for (const part of words.segment(subject.toLowerCase())) {
    if (part.isWordLike && part.segment.length > 1 && /\p{L}/u.test(part.segment) && !common.test(part.segment))
      terms.add(part.segment)
    if (terms.size >= 24)
      break
  }

  const found = new Set<string>()
  for (const term of terms) {
    const matches = entries.filter(entry => entry.description.toLowerCase().includes(term) || entry.body.toLowerCase().includes(term))
    if (matches.length === 1)
      found.add(matches[0]!.id)
  }
  return found
}

/**
 * Check the pending write against the owner's latest turn, independent of the model's chosen ID.
 * A clarification binds to the immediately preceding exchange in this session. The caller still checks the
 * selected persona and compares the version under the storage lock before committing.
 */
export function canWriteMemory(
  input: MemoryWrite,
  entries: readonly MemoryEntry[],
  messages: readonly ChatHistoryItem[],
  personaId: string,
  turnId: string,
) {
  const currentIndex = messages.findLastIndex(message => message.role === 'user')
  const current = messages[currentIndex]
  if (!current || current.id !== turnId || current.notice || current.sentByCard)
    return false
  const target = input.id ? entries.find(entry => entry.id === input.id) : undefined
  if (input.id && (!target || target.disabled || target.persona !== personaId))
    return false
  const text = extractMessageText(current).trim()
  if (cancellation.test(text))
    return false

  const last = messages[currentIndex - 1]
  const previous = messages[currentIndex - 2]
  const reply = last?.role === 'assistant' && !last.interrupted && !last.proactive ? extractMessageText(last).trim() : ''
  const request = previous?.role === 'user' && !previous.notice && !previous.sentByCard ? extractMessageText(previous).trim() : ''
  const edit = change.exec(text)
  const asked = last?.role === 'assistant' && (last.slices.some(slice => slice.type === 'choices') || /[?？]/u.test(reply))
  const clarification = !edit && asked && change.test(request) && !/^(?:记住|请记住|remember\b)/iu.test(text)
  if (!edit && !clarification) {
    if (both.test(text) || text.startsWith('只改'))
      return false
    return !target || !/^(?:just|only|both)\b/iu.test(text)
  }

  if (!target || conditional.test(text) || (current.createdAt !== undefined && target.updatedAt > current.createdAt))
    return false

  const active = entries.filter(entry => !entry.disabled && (!entry.persona || entry.persona === personaId))
  if (clarification) {
    if (!last || previous?.createdAt === undefined || target.updatedAt > previous.createdAt || conditional.test(request) || cancellation.test(request))
      return false
    if (current.replyToMessageId && current.replyToMessageId !== last.id)
      return false
    const offered = namedEntries(active, reply)
    if (!offered.has(target.id))
      return false
    if (both.test(text))
      return offered.size === 2
    const picked = namedEntries(active, text)
    return picked.size === 1 && picked.has(target.id)
  }

  // Isolate the topic before the replacement value, which can be a normalized calendar date in the tool payload.
  const subject = (edit?.[1] ?? text.slice(0, edit?.index)).trim()
  const named = namedEntries(active, subject)
  if (named.size)
    return named.has(target.id) && (named.size === 1 || (named.size === 2 && multiple.test(subject)))
  if (subject && !common.test(subject))
    return false
  if (active.length === 1)
    return true
  const recent = namedEntries(active, reply)
  return recent.size === 1 && recent.has(target.id)
}
