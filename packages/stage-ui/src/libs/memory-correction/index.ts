import type { ChatHistoryItem } from '../../types/chat'
import type { MemoryEntry, MemoryWrite } from '../../types/memory'

import { extractMessageText } from '../chat-sync/wire-message'

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

// Match the subject separately from the old and new values. Neither value can identify the target.
const change = /改[到成为至]|更正为|推迟到|提前到|调整[到为至]|不是(?=.{1,48}是)|\b(?:change|move|reschedule|update|switch)\s+(\S+(?:\s+\S+){0,23}?)\s+to\b/iu
const remember = /^(?:请(?:帮我)?|帮我)?(?:记住|记下|记录)|^(?:(?:can|could) you )?(?:please\s+)?(?:remember|save|record)\b/iu
const cancellation = /^(?:算了|不改了|取消|跳过|never mind\b|cancel\b|skip\b)/iu
const negative = /(?:不|别|无需|禁止)[^。！？]{0,48}(?:改|更正|调整|推迟|提前|记住|记录|保存)|\b(?:not|never|don['’]t|shouldn['’]t|won['’]t)\s+(?:\w+\s+){0,3}(?:change|move|reschedule|update|switch|remember|save|record)\b/iu
const conditional = /如果|假设|假如|假使|要是|倘若|万一|\b(?:if|suppose|supposing|imagine|hypothetically)\b/iu
const multiple = /都$|\bboth\b/iu
const both = /^(?:两个都改|两项都改|both(?: of them)?)[。.!！]?$/iu
const common = /^(?:the|it|that|this|both|one|just|only|please|to|or|and|my|改到|只改|还是|两项|两个|那个|这个)$/iu

function ownerTurn(messages: readonly ChatHistoryItem[], turnId: string) {
  const index = messages.findLastIndex(message => message.role === 'user')
  const current = messages[index]
  if (!current || !turnId || current.id !== turnId || current.notice || current.sentByCard)
    return
  const last = messages[index - 1]
  const reply = last?.role === 'assistant' && !last.interrupted && !last.proactive ? last : undefined
  return { current, text: extractMessageText(current).trim(), reply, previous: messages[index - 2], messages }
}

/** The caller checks the private session. Only an explicit request on the current owner turn permits a lookup. */
export function canReadMemoryHistory(messages: readonly ChatHistoryItem[], turnId: string) {
  const text = ownerTurn(messages, turnId)?.text
  if (!text || conditional.test(text) || /不要|不用|别|不想|无需|\b(?:not|never|don['’]t)\b/iu.test(text))
    return false

  const past = /之前|以前|原来|原先|最初|当时|上次|记忆历史|历史(?:版本|记录|记忆)|旧版|上一版|原话|改过|改了|变过/u
  const ask = /怎么|什么|多少|哪|几|何时|过吗|查看|查询|追溯|回顾|给我看|告诉我|复述|列出|找出|说过的原话/u
  const englishPast = /\b(?:before(?=[?.!]*$)|previous(?:ly)?|original(?:ly)?|earlier|(?:memory|revision|version|change) history|last time|used to|changed|did I (?:say|tell|ask|change)|my exact words|past versions?)\b/iu
  const englishAsk = /^(?:(?:can|could|will|would) you\s+)?(?:please\s+)?(?:what|when|which|how|show|tell|list|quote|recall|check|look up|remind)\b/iu
  return (past.test(text) && ask.test(text)) || (englishPast.test(text) && englishAsk.test(text))
}

function subjectTerms(subject: string) {
  const terms = new Set<string>()
  for (const part of words.segment(subject.toLowerCase())) {
    if (part.isWordLike && part.segment.length > 1 && /\p{L}/u.test(part.segment) && !common.test(part.segment))
      terms.add(part.segment)
    if (terms.size >= 24)
      break
  }

  // Some Chinese nouns, including 交期, split into single characters.
  if (!terms.size) {
    const phrase = subject.match(/\p{Script=Han}{2,}/u)?.[0]
    if (phrase && !common.test(phrase))
      terms.add(phrase)
  }
  // A drawing deadline and a budget deadline can coexist. Prefer the specific topic when present.
  if (terms.size > 1) {
    terms.delete('交期')
    terms.delete('deadline')
  }
  return terms
}

/** A term shared by several candidates cannot identify a single record or authorize a new one. */
function namedEntries(entries: readonly MemoryEntry[], subject: string) {
  const terms = subjectTerms(subject)
  const found = new Set<string>()
  let matched = false
  for (const term of terms) {
    const matches = entries.filter(entry => entry.description.toLowerCase().includes(term) || entry.body.toLowerCase().includes(term))
    if (matches.length)
      matched = true
    if (matches.length === 1)
      found.add(matches[0]!.id)
  }
  return { found, matched, named: terms.size > 0 }
}

function declined(text: string) {
  if (!text || cancellation.test(text) || negative.test(text) || conditional.test(text))
    return true
  return /[?？]|(?:吗|呢)[。！!]?$/u.test(text) && !/^(?:can|could) you (?:please )?remember that\b/iu.test(text)
}

type OwnerTurn = NonNullable<ReturnType<typeof ownerTurn>>

function isQuestion(message: ChatHistoryItem) {
  return message.role === 'assistant'
    && (message.slices.some(slice => slice.type === 'choices') || /[?？]/u.test(extractMessageText(message)))
}

/** A stale or unclear answer must not fall through to an ordinary write. */
function clarificationOf({ previous, reply, text, current, messages }: OwnerTurn) {
  const mismatched = current.replyToMessageId && current.replyToMessageId !== reply?.id
  if (mismatched) {
    const quoted = messages.findLast(message => message.id === current.replyToMessageId)
    if (!quoted || (isQuestion(quoted) && !remember.test(text) && !change.test(text)))
      return false
  }
  if (previous?.role !== 'user' || change.test(text) || remember.test(text))
    return
  const request = extractMessageText(previous).trim()
  if (!change.test(request))
    return
  if (!reply || mismatched)
    return false
  if (!isQuestion(reply))
    return
  if (!previous.id || previous.notice || previous.sentByCard || previous.createdAt === undefined || declined(request) || declined(text))
    return false
  if (/不是|不要|别|不用|\b(?:not|neither|don['’]t)\b/iu.test(text))
    return false
  const question = extractMessageText(reply).toLowerCase()
  if (!both.test(text) && ![...subjectTerms(text)].some(term => question.includes(term)))
    return false
  return previous
}

/** After target validation, keep the original correction alongside the owner's selection as separate evidence. */
export function memoryCorrectionRequest(messages: readonly ChatHistoryItem[], turnId: string): ChatHistoryItem | undefined {
  const turn = ownerTurn(messages, turnId)
  const request = turn && clarificationOf(turn)
  return request === false ? undefined : request
}

function targetsOf(turn: OwnerTurn, active: readonly MemoryEntry[], visible: readonly MemoryEntry[], edit: RegExpExecArray | null) {
  const { text, reply } = turn
  const recent = reply ? extractMessageText(reply).trim() : ''
  if (!edit) {
    const offered = namedEntries(active, recent).found
    if (both.test(text))
      return offered.size === 2 ? offered : undefined
    const picked = namedEntries(active, text).found
    if (picked.size === 1 && [...picked].every(id => offered.has(id)))
      return picked
    return
  }

  const subject = (edit[1] ?? text.slice(0, edit.index)).replace(remember, '').replace(/(?:从|\bfrom\b).*$/iu, '').trim()
  const { found, named, matched } = namedEntries(active, subject)
  if (multiple.test(subject))
    return found.size === 2 ? found : undefined
  if (found.size === 1)
    return found
  if (found.size || matched)
    return
  // A disabled match also blocks a duplicate. Unrelated memories do not prevent an explicit first record.
  if (named) {
    if (remember.test(text) && !namedEntries(visible, subject).matched)
      return 'new'
    return
  }
  if (subject && !common.test(subject))
    return
  if (active.length === 1)
    return new Set([active[0]!.id])
  const topics = namedEntries(active, recent).found
  return topics.size === 1 ? topics : undefined
}

function validWrites(
  inputs: readonly MemoryWrite[],
  entries: readonly MemoryEntry[],
  messages: readonly ChatHistoryItem[],
  personaId: string,
  turnId: string,
  requireAll: boolean,
) {
  const turn = ownerTurn(messages, turnId)
  if (!inputs.length || !turn || declined(turn.text))
    return false
  const { current, text } = turn
  const request = clarificationOf(turn)
  if (request === false)
    return false
  const edit = change.exec(text)
  const ids = new Set<string>()
  const asOf = request?.createdAt ?? current.createdAt
  for (const { id, description, body } of inputs) {
    if (id === undefined) {
      // Only settings can restore a paused fact. A new id must not bypass that decision.
      const name = description.trim().toLowerCase()
      const fact = body.trim().toLowerCase()
      if (entries.some(entry => entry.disabled && (!entry.persona || entry.persona === personaId)
        && (entry.description.trim().toLowerCase() === name || entry.body.trim().toLowerCase() === fact))) {
        return false
      }
      continue
    }
    const target = entries.find(entry => entry.id === id)
    if (!id || ids.has(id) || !target || target.disabled || target.persona !== personaId || asOf === undefined || target.updatedAt > asOf)
      return false
    ids.add(id)
  }

  if (!edit && !request) {
    if (both.test(text) || text.startsWith('只改'))
      return false
    return !ids.size || !/^(?:just|only|both)\b/iu.test(text)
  }

  const visible = entries.filter(entry => !entry.persona || entry.persona === personaId)
  const active = visible.filter(entry => !entry.disabled)
  const targets = targetsOf(turn, active, visible, edit)
  if (targets === 'new')
    return !ids.size && inputs.length === 1
  if (!targets || ids.size !== inputs.length || (requireAll && ids.size !== targets.size))
    return false
  return [...ids].every(id => targets.has(id))
}

/** Check whether one proposed entry is among the targets of the current turn. */
export function canWriteMemory(
  input: MemoryWrite,
  entries: readonly MemoryEntry[],
  messages: readonly ChatHistoryItem[],
  personaId: string,
  turnId: string,
) {
  return validWrites([input], entries, messages, personaId, turnId, false)
}

/** Resolve the complete selection once. The store must compare every version again under its write lock. */
export function canWriteMemoryBatch(
  inputs: readonly MemoryWrite[],
  entries: readonly MemoryEntry[],
  messages: readonly ChatHistoryItem[],
  personaId: string,
  turnId: string,
) {
  return validWrites(inputs, entries, messages, personaId, turnId, true)
}
