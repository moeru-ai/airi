import type { MemoryEntry } from '../types/memory'
import type { MemoryCandidate } from './memory-budget'
import type { MemoryKind } from './memory-knowledge'

import { allocateMemory } from './memory-budget'
import { MEMORY_KINDS, memoryKnowledgeOf, memorySearchText, normalizeMemoryTag, sortedMemoryEntries } from './memory-knowledge'

const encoder = new TextEncoder()
/** Limits memory's contribution independently of the conversation's history limit. */
const INDEX_BYTES = 4096
const SEARCH_BYTES = 8192
const SEARCH_PAGE_SIZE = 12

function visible(entry: MemoryEntry, persona: string) {
  return !entry.persona || entry.persona === persona
}

/**
 * Makes a single index line without splitting a Unicode character.
 *
 * @example
 * descriptionOf({ description: 'Likes\n tea' } as MemoryEntry)
 * // => 'Likes tea'
 */
function descriptionOf(entry: MemoryEntry) {
  const text = entry.description.replace(/\s+/gu, ' ').trim()
  const points = Array.from(text)
  return points.length > 150 ? `${points.slice(0, 149).join('')}…` : text
}

function indexLine(entry: MemoryEntry) {
  const knowledge = memoryKnowledgeOf(entry)
  const category = knowledge ? ` [${knowledge.kind}: ${knowledge.topic.replace(/\s+/gu, ' ')}]` : ''
  return `- ${entry.id}:${category} ${descriptionOf(entry)}`
}

/**
 * Builds a stable, bounded index. Omitted entries remain searchable and stored.
 * The budget includes group headings and the omission notice. Empty character ids read general entries only.
 */
export function memoryIndexFor(entries: MemoryEntry[], persona: string) {
  const eligible = entries.filter(entry => visible(entry, persona))
  if (!eligible.length)
    return ''
  // Reserve framing before selection, so even imported descriptions cannot overrun the prefix.
  const framing = `Your own:\nGeneral:\n\n${eligible.length} additional memories. Use builtIn_searchMemory to find them.`
  const candidates = eligible.map((entry, index) => {
    const line = indexLine(entry)
    const importance = memoryKnowledgeOf(entry)?.importance
    const priority = importance === 'high' ? 2 : importance === 'low' ? 0 : 1
    return {
      id: entry.id,
      pinned: false,
      options: [{ value: line, cost: encoder.encode(`${line}\n`).length, utility: priority + (index + 1) / (eligible.length + 1) }],
    }
  })
  const allocation = allocateMemory(candidates, INDEX_BYTES - encoder.encode(framing).length)
  const own: string[] = []
  const general: string[] = []
  for (const entry of eligible) {
    const choice = allocation.chosen.get(entry.id)
    if (choice)
      (entry.persona ? own : general).push(choice.value)
  }
  return [
    ...(own.length ? [`Your own:\n${own.join('\n')}`] : []),
    ...(general.length ? [`General:\n${general.join('\n')}`] : []),
    ...(allocation.dropped.length ? [`${allocation.dropped.length} additional memories. Use builtIn_searchMemory to find them.`] : []),
  ].join('\n')
}

/**
 * Searches all visible facts, including bodies omitted from the prompt index.
 * Returns bounded JSON with ids, ownership, saved times, and full bodies when they fit.
 * Search is lexical. Empty queries browse all entries. Offset pages through relevance order, newest first on ties.
 */
export function searchMemoryEntries(entries: MemoryEntry[], persona: string, query: string, offset: number) {
  const terms = [...new Set(query.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu))].slice(0, 32)
  const ranked = entries.filter(entry => visible(entry, persona)).map((entry) => {
    const description = entry.description.normalize('NFKC').toLowerCase()
    const body = memorySearchText(entry).normalize('NFKC').toLowerCase()
    const score = terms.reduce((sum, term) => sum + (description.includes(term) ? 2 : 0) + (body.includes(term) ? 1 : 0), 0)
    return { entry, score }
  }).filter(hit => !terms.length || hit.score > 0).sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt || a.entry.id.localeCompare(b.entry.id))
  const page = ranked.slice(offset, offset + SEARCH_PAGE_SIZE)
  const nextOffset = offset + page.length < ranked.length ? offset + page.length : null
  const envelope = { total: ranked.length, nextOffset, omitted: 0, hits: [] as unknown[] }
  const candidates: MemoryCandidate<string>[] = page.map(({ entry, score }) => {
    const knowledge = memoryKnowledgeOf(entry)
    const summary = {
      id: entry.id,
      scope: entry.persona ? 'own' : 'general',
      description: descriptionOf(entry),
      date: entry.date,
      updatedAt: entry.updatedAt,
      ...(knowledge ? { kind: knowledge.kind, topic: knowledge.topic, tags: knowledge.tags, importance: knowledge.importance } : {}),
      representation: 'index',
    }
    const brief = JSON.stringify(summary)
    const full = JSON.stringify(knowledge
      ? { ...summary, representation: 'knowledge', knowledge }
      : { ...summary, representation: 'body', body: entry.body })
    return { id: entry.id, pinned: true, options: [
      { value: brief, cost: encoder.encode(brief).length + 1, utility: 1 + score },
      { value: full, cost: encoder.encode(full).length + 1, utility: 1.5 + score },
    ] }
  })
  const allocation = allocateMemory(candidates, SEARCH_BYTES - encoder.encode(JSON.stringify(envelope)).length - 32)
  // Restore relevance order after the allocator's backward reconstruction.
  const hits = page.flatMap(({ entry }) => {
    const choice = allocation.chosen.get(entry.id)
    return choice ? [JSON.parse(choice.value) as unknown] : []
  })
  return JSON.stringify({ ...envelope, omitted: allocation.dropped.length, hits })
}

/**
 * Reads an exact body slice within its serialized byte budget. Offsets use JavaScript UTF-16 code units.
 * `nextOffset` continues a long imported fact without overwriting its stored text or splitting a Unicode character.
 */
export function readMemoryPage(entry: MemoryEntry, offset: number, budgetBytes: number) {
  const knowledge = memoryKnowledgeOf(entry)
  if (knowledge && offset === 0) {
    const document = JSON.stringify({
      id: entry.id,
      scope: entry.persona ? 'own' : 'general',
      date: entry.date,
      updatedAt: entry.updatedAt,
      offset: 0,
      nextOffset: null,
      representation: 'knowledge',
      knowledge,
    })
    if (encoder.encode(document).length <= budgetBytes)
      return document
  }
  const result = (end: number) => JSON.stringify({
    id: entry.id,
    scope: entry.persona ? 'own' : 'general',
    date: entry.date,
    updatedAt: entry.updatedAt,
    offset,
    nextOffset: end < entry.body.length ? end : null,
    body: entry.body.slice(offset, end),
  })
  if (offset > 0 && /[\uDC00-\uDFFF]/u.test(entry.body[offset] ?? '') && /[\uD800-\uDBFF]/u.test(entry.body[offset - 1] ?? ''))
    return JSON.stringify({ id: entry.id, error: 'Offset splits a Unicode character. Use the previous nextOffset.' })
  let low = Math.min(offset, entry.body.length)
  let high = Math.min(entry.body.length, low + budgetBytes)
  while (low < high) {
    const end = Math.ceil((low + high) / 2)
    if (encoder.encode(result(end)).length <= budgetBytes)
      low = end
    else
      high = end - 1
  }
  if (low < entry.body.length && /[\uD800-\uDBFF]/u.test(entry.body[low - 1] ?? ''))
    low--
  return result(low)
}

/** Filters a paged catalog independently of the selected search runtime. Empty topic and tags match every value. */
export interface MemoryCatalogFilter {
  kind: MemoryKind | 'all'
  topic: string
  tags: string[]
  offset: number
}

/** Lists metadata by category and topic. The next page starts after the last emitted entry, so byte limits skip nothing. */
export function memoryCatalogFor(entries: MemoryEntry[], persona: string, filter: MemoryCatalogFilter) {
  const topic = normalizeMemoryTag(filter.topic)
  const tags = filter.tags.map(normalizeMemoryTag)
  const filtered = sortedMemoryEntries(entries.filter(entry => visible(entry, persona))).filter((entry) => {
    const knowledge = memoryKnowledgeOf(entry)
    return (filter.kind === 'all' || filter.kind === (knowledge?.kind ?? 'unclassified'))
      && (!topic || normalizeMemoryTag(knowledge?.topic ?? '').includes(topic))
      && tags.every(tag => knowledge?.tags.some(value => normalizeMemoryTag(value) === tag))
  })
  const categories = Object.fromEntries(MEMORY_KINDS.map(kind => [kind, 0]))
  for (const entry of filtered)
    categories[memoryKnowledgeOf(entry)?.kind ?? 'unclassified']!++
  const hits: object[] = []
  const result = (nextOffset: number | null) => JSON.stringify({ total: filtered.length, categories, nextOffset, hits })
  for (const entry of filtered.slice(filter.offset, filter.offset + SEARCH_PAGE_SIZE)) {
    const knowledge = memoryKnowledgeOf(entry)
    hits.push({
      id: entry.id,
      scope: entry.persona ? 'own' : 'general',
      description: descriptionOf(entry),
      kind: knowledge?.kind ?? 'unclassified',
      ...(knowledge ? { topic: knowledge.topic, tags: knowledge.tags, importance: knowledge.importance } : {}),
      updatedAt: entry.updatedAt,
    })
    if (encoder.encode(result(filter.offset + hits.length)).length > SEARCH_BYTES) {
      hits.pop()
      break
    }
  }
  const next = filter.offset + hits.length
  return result(next < filtered.length ? next : null)
}
