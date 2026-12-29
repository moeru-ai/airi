import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { MemoryEntry } from '../../types/memory'

import { measureContextBudget, resolveContextBudgetLimits } from '@proj-airi/core-agent'
import { tool } from '@xsai/text'
import { description, is, maxLength, minLength, nullable, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { memoryIdSchema } from '../memory-sync/protocol'
import { SEARCH_MEMORY_TOOL_NAME } from '../memory-tool-names'

export { SEARCH_MEMORY_TOOL_NAME }

/** Cap the repeated prompt prefix even when the provider reports a large context window. */
const MAX_INDEX_BYTES = 8 * 1024
/** A tool result stays in the conversation beyond the current step. */
const MAX_PAGE_BYTES = 4 * 1024
const searchHint = `Partial index. Use ${SEARCH_MEMORY_TOOL_NAME} to find other entries before you add or update a fact.`
const words = new Intl.Segmenter(undefined, { granularity: 'word' })

const searchParameters = strictObject({
  query: pipe(string(), maxLength(256), description('A word or phrase to find in descriptions and bodies. Use an empty string to list all.')),
  afterId: pipe(nullable(pipe(string(), minLength(1), maxLength(64))), description('Start with null. For more results, use nextAfterId with the same query.')),
})

/**
 * Allow up to one eighth of the Compact byte threshold for the index. Keep room for a search hint on small windows.
 * The whole request still needs its own measurement, including the current tool schemas and history.
 */
export function memoryIndexBudget(contextWindowTokens?: number, modelMaxOutputTokens?: number, requestedOutputTokens?: number) {
  const limits = resolveContextBudgetLimits({ contextWindowTokens, modelMaxOutputTokens, requestedOutputTokens })
  return Math.max(128, Math.min(MAX_INDEX_BYTES, Math.floor(limits.softLimitBytes / 8)))
}

interface IndexOptions {
  /** The current owner message. Only an overflowing index uses it for ranking. */
  query?: string
  /** UTF-8 bytes for the index, including headings and the search hint. @default 8192 */
  maxBytes?: number
}

function visibleTo(entry: MemoryEntry, personaId: string) {
  return is(memoryIdSchema, entry.id) && !entry.disabled && !entry.erasurePending && (!entry.persona || entry.persona === personaId)
}

function rank(entries: readonly MemoryEntry[], query: string) {
  // Bound the work per entry even when the owner pastes a document. Keep distinct words for scripts without spaces.
  const terms = new Set<string>()
  for (const part of words.segment(query.slice(0, 512).toLowerCase())) {
    if (part.isWordLike)
      terms.add(part.segment)
    if (terms.size >= 24)
      break
  }
  return entries.map((entry) => {
    let score = 0
    const content = terms.size ? `${entry.description}\n${entry.body}`.toLowerCase() : ''
    for (const term of terms) {
      if (content.includes(term))
        score++
    }
    return { entry, score }
  }).sort((a, b) => {
    // A bulk import shares one timestamp. Its UUIDv7 IDs retain insertion order.
    return b.score - a.score || b.entry.updatedAt - a.entry.updatedAt || (a.entry.id < b.entry.id ? 1 : a.entry.id > b.entry.id ? -1 : 0)
  }).map(item => item.entry)
}

function formatIndex(entries: readonly MemoryEntry[], maxBytes: number, query: string | undefined): string {
  const own: string[] = []
  const general: string[] = []
  const hint = query === undefined ? searchHint : ''
  let used = measureContextBudget(hint).totalBytes
  if (used > maxBytes)
    return maxBytes >= SEARCH_MEMORY_TOOL_NAME.length ? SEARCH_MEMORY_TOOL_NAME : ''
  for (const entry of entries) {
    const group = entry.persona ? own : general
    const heading = entry.persona ? 'Your own:' : 'General:'
    const line = `- ${entry.id}: ${entry.description}`
    // Headings and newlines are ASCII. The description can contain multiple bytes per character.
    const cost = measureContextBudget(line).totalBytes + (group.length ? 0 : heading.length + 1) + (used ? 1 : 0)
    if (used + cost > maxBytes) {
      if (query !== undefined)
        return formatIndex(rank(entries, query), maxBytes, undefined)
      // A shorter entry can still fit. Omitted ids remain available through search.
      continue
    }
    if (!group.length)
      group.push(heading)
    group.push(line)
    used += cost
  }
  return [...own, ...general, ...(hint ? [hint] : [])].join('\n')
}

/**
 * Build the card's index from active memories only. Keep the full index in storage order when it fits.
 * On overflow, prefer query matches, then recent edits. The prompt lists descriptions and never includes body text.
 */
export function projectMemoryIndex(entries: readonly MemoryEntry[], personaId: string, options: IndexOptions = {}) {
  const visible = entries.filter(entry => visibleTo(entry, personaId))
  const maxBytes = options.maxBytes ?? MAX_INDEX_BYTES
  return formatIndex(visible, maxBytes, options.query ?? '')
}

function page(entries: readonly MemoryEntry[], personaId: string, query: string, afterId: string | null) {
  const term = query.trim().toLowerCase()
  // A deleted cursor entry still identifies the next page. Edits to descriptions do not change the id order.
  const matches = entries
    .filter(entry => visibleTo(entry, personaId) && (afterId === null || entry.id < afterId)
      && (!term || entry.description.toLowerCase().includes(term) || entry.body.toLowerCase().includes(term)))
    .sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  const results: { id: string, scope: string, description?: string }[] = []
  // Reserve the whole envelope and a maximum-length id for the next page.
  let used = JSON.stringify({ entries: [], nextAfterId: 'x'.repeat(64) }).length
  for (const entry of matches) {
    const row = { id: entry.id, scope: entry.persona ? 'own' : 'general', description: entry.description }
    const cost = measureContextBudget(row).totalBytes + (results.length ? 1 : 0)
    if (used + cost > MAX_PAGE_BYTES) {
      // An imported description can exceed a full page. Return its id alone so the model can still read it.
      if (!results.length)
        results.push({ id: row.id, scope: row.scope })
      break
    }
    results.push(row)
    used += cost
  }
  return JSON.stringify({ entries: results, nextAfterId: results.length < matches.length ? results.at(-1)?.id : null })
}

/**
 * Search only the active entries that the card can read when the call executes.
 * A tool step can change the index between two calls, so each page reads the store again.
 */
export async function createMemorySearchTool(entries: () => readonly MemoryEntry[], personaId: string): Promise<ExecutableTool> {
  return tool({
    name: SEARCH_MEMORY_TOOL_NAME,
    description: 'Find memory ids across your own and general entries. Read an entry by id when its description is absent or incomplete.',
    inputSchema: await toJsonSchema(searchParameters) as JSONSchema7,
    strict: true,
    execute: async (rawInput) => {
      const parsed = safeParse(searchParameters, rawInput)
      if (!parsed.success)
        return 'Give a query up to 256 characters and an afterId from the last page, or null for the first page.'
      return page(entries(), personaId, parsed.output.query, parsed.output.afterId)
    },
  })
}
