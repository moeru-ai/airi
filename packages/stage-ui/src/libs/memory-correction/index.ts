import type { ChatHistoryItem } from '../../types/chat'
import type { MemoryEntry, MemoryWrite } from '../../types/memory'

import { extractMessageText } from '../chat-sync/wire-message'

const words = new Intl.Segmenter(undefined, { granularity: 'word' })

// Match the subject separately from the old and new values. Neither value can identify the target.
const change = /改[到成为至]|更正为|(?:推迟|提前|延期)[到至]|调整[到为至]|不是(?=.{1,48}是)|\b(?:change|move|reschedule|postpone|update|switch)\s+(\S+(?:\s+\S+){0,23}?)\s+(?:to|until)\b/iu
const remember = /^(?:请(?:帮我)?|帮我)?(?:记住|记下|记录)|^(?:(?:can|could) you )?(?:please\s+)?(?:remember|save|record)\b/iu
const cancellation = /^(?:算了|不改了|取消|跳过|never mind\b|cancel\b|skip\b)/iu
const negative = /(?:不|别|无需|禁止)[^。！？]{0,48}(?:改|动|更正|更新|调整|推迟|延期|提前|记|存|忘|停用)|\b(?:not|never|don['’]t|shouldn['’]t|won['’]t)\s+(?:\w+\s+){0,3}(?:change|move|reschedule|postpone|update|switch|remember|save|record|store|forget|disable|pause)\b/iu
const pause = /^(?:(?:请(?:帮我)?|帮我)?(?:忘记|忘掉|忘了|停用)\s*(.+)|(?:请(?:帮我)?|帮我)?把(.+?)(?:忘记|忘掉|忘了|停用)[吧。！!]*|(?:please\s+)?(?:forget(?:\s+about)?|disable|pause)\s+(.+))$/iu
const conditional = /如果|假设|假如|假使|要是|倘若|万一|\b(?:if|suppose|supposing|imagine|hypothetically)\b/iu
const multiple = /都$|\bboth\b/iu
const both = /^(?:两个都改|两项都改|both(?: of them)?)[。.!！]?$/iu
const common = /^(?:the|it|that|this|both|one|just|only|please|to|or|and|my|in|on|of|for|about|改到|只改|还是|两项|两个|那个|这个|我的)$/iu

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
export function canReadMemoryHistory(messages: readonly ChatHistoryItem[], turnId: string, entries: readonly MemoryEntry[] = []) {
  const text = ownerTurn(messages, turnId)?.text
  if (!text || conditional.test(text) || /不要|不用|别|不想|无需|\b(?:not|never|don['’]t)\b/iu.test(text))
    return false

  const past = /之前|以前|原来|原先|最初|当时|上次(?=.{0,16}(?:我说|我提|我告诉|我们|记住|记录|说过|提到))|记忆历史|历史(?:版本|记录|记忆)|旧版|上一版|原话|改过|改了|变过/u
  const ask = /怎么|什么|多少|哪|几|何时|过吗|查看|查询|追溯|回顾|给我看|告诉我|复述|列出|找出|说过的原话/u
  const englishPast = /\b(?:before(?=[?.!]*$)|previous(?:ly)?|original(?:ly)?|earlier|(?:memory|revision|version|change) history|(?:I|we) (?:said|told|changed|discussed|used to)|did (?:I|we) (?:say|tell|ask|change|discuss)|my exact words|past versions?|what changed (?:in|about) (?:my|our) (?:memory|memories))\b/iu
  const englishAsk = /^(?:(?:can|could|will|would) you\s+)?(?:please\s+)?(?:what|when|which|how|show|tell|list|quote|recall|check|look up|remind)\b/iu
  if (!(past.test(text) && ask.test(text)) && !(englishPast.test(text) && englishAsk.test(text)))
    return false
  if (/我(?:们)?(?:之前|以前|原来|最初|当时|上次)?(?:是?怎么说|说|提|告诉|记)|记忆历史|历史记忆|原话|\b(?:I|we|my|our|memory history|revision history)\b/iu.test(text))
    return true
  // A date question can refer to a public event. Look for the subject in the current personal entries.
  const subject = text.replace(/之前|以前|原来|原先|最初|当时|什么|多少|哪里|哪天|怎么|何时|告诉我|请给我看|\b(?:what|when|which|how|was|were|is|did|before|previous|original|earlier|show|tell|me)\b/giu, ' ')
  return namedEntries(entries, subject).matched
    || (/\bdeadline\b/iu.test(subject) && entries.some(entry => /\bdue\b/iu.test(entry.description)))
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
    // Match complete English words. A request about a line cannot select an entry about a deadline.
    const word = /^[a-z]+$/u.test(term) ? new RegExp('\\b' + term + '\\b', 'iu') : undefined
    const matches = entries.filter(entry => word
      ? word.test(entry.description) || word.test(entry.body)
      : entry.description.toLowerCase().includes(term) || entry.body.toLowerCase().includes(term))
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

/** Only the owner can pause a single, unambiguous personal entry from chat. */
export function resolveMemoryPause(entries: readonly MemoryEntry[], messages: readonly ChatHistoryItem[], personaId: string, turnId: string) {
  const turn = ownerTurn(messages, turnId)
  if (!turn || turn.current.createdAt === undefined || declined(turn.text))
    return
  const match = pause.exec(turn.text)
  const subject = match?.[1] ?? match?.[2] ?? match?.[3]
  if (!subject)
    return
  const visible = entries.filter(entry => !entry.disabled && (!entry.persona || entry.persona === personaId))
  const { found } = namedEntries(visible, subject)
  if (found.size !== 1)
    return
  const entry = visible.find(candidate => found.has(candidate.id))
  if (entry?.persona === personaId && entry.updatedAt <= turn.current.createdAt)
    return entry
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

/** Resolve the evidence and all targets in one pass. The store checks the versions again under its write lock. */
export function resolveMemoryWriteBatch(
  inputs: readonly MemoryWrite[],
  entries: readonly MemoryEntry[],
  messages: readonly ChatHistoryItem[],
  personaId: string,
  turnId: string,
) {
  const turn = ownerTurn(messages, turnId)
  if (!inputs.length || !turn || declined(turn.text) || pause.test(turn.text))
    return
  const { current, text } = turn
  const request = clarificationOf(turn)
  if (request === false)
    return
  const evidence = { source: current, request }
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
        return
      }
      continue
    }
    const target = entries.find(entry => entry.id === id)
    if (!id || ids.has(id) || !target || target.disabled || target.persona !== personaId || asOf === undefined || target.updatedAt > asOf)
      return
    ids.add(id)
  }

  if (!edit && !request) {
    if (both.test(text) || text.startsWith('只改') || canReadMemoryHistory(messages, turnId, entries.filter(entry => entry.persona === personaId && !entry.disabled)))
      return
    if (ids.size && /^(?:just|only|both)\b/iu.test(text))
      return
    return evidence
  }

  const visible = entries.filter(entry => !entry.persona || entry.persona === personaId)
  const active = visible.filter(entry => !entry.disabled)
  const targets = targetsOf(turn, active, visible, edit)
  if (targets === 'new')
    return !ids.size && inputs.length === 1 ? evidence : undefined
  if (!targets || ids.size !== inputs.length || ids.size !== targets.size)
    return
  return [...ids].every(id => targets.has(id)) ? evidence : undefined
}
