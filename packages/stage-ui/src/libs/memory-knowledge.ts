import type { InferOutput } from 'valibot'

import type { MemoryEntry } from '../types/memory'

import { array, literal, maxLength, minLength, nullable, picklist, pipe, regex, safeParse, strictObject, string, union } from 'valibot'

const text = (limit: number) => pipe(string(), minLength(1), maxLength(limit), regex(/\S/))
const metadata = {
  topic: text(80),
  tags: pipe(array(text(40)), maxLength(6)),
  importance: picklist(['low', 'normal', 'high']),
}

/** Facts and companion preferences retain the evidence reported by the writer. */
export const knowledgeInputSchema = strictObject({
  ...metadata,
  kind: picklist(['fact', 'preference', 'relationship', 'boundary', 'milestone']),
  content: text(2000),
  evidence: text(1000),
})

/** A retrospective lesson records an observed failure and the evidence for its correction. */
export const lessonInputSchema = strictObject({
  ...metadata,
  kind: literal('lesson'),
  situation: text(500),
  mistake: text(1000),
  correction: text(1000),
  evidence: text(1000),
  appliesWhen: text(500),
})

const originSchema = nullable(strictObject({ sessionId: text(256), turnId: text(256) }))
const envelope = { format: literal('airi-memory/v1'), origin: originSchema }
const knowledgeSchema = union([
  strictObject({ ...envelope, ...knowledgeInputSchema.entries }),
  strictObject({ ...envelope, ...lessonInputSchema.entries }),
])

export type MemoryKnowledge = InferOutput<typeof knowledgeSchema>
export type KnowledgeInput = InferOutput<typeof knowledgeInputSchema> | InferOutput<typeof lessonInputSchema>
export type MemoryOrigin = InferOutput<typeof originSchema>

/** Category order is shared by the LLM catalog and Settings. Plain text has its own supported category. */
export const MEMORY_KINDS = ['fact', 'preference', 'relationship', 'boundary', 'milestone', 'lesson', 'unclassified'] as const
export type MemoryKind = typeof MEMORY_KINDS[number]

/**
 * Canonical tags make filters independent of case, repeated spaces, and Unicode presentation.
 *
 * @example
 * normalizeMemoryTag('  Tea  TIME ')
 * // => 'tea time'
 */
export function normalizeMemoryTag(value: string) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/** Serializes a validated knowledge record. The application supplies origin, never the model's tool arguments. */
export function encodeMemoryKnowledge(input: KnowledgeInput, origin: MemoryOrigin) {
  const parsed = safeParse(knowledgeSchema, {
    ...input,
    format: 'airi-memory/v1',
    origin,
    tags: [...new Set(input.tags.map(normalizeMemoryTag))].sort(),
  })
  if (!parsed.success)
    throw new Error('Invalid structured memory.')
  return JSON.stringify(parsed.output)
}

/** Detects the structured body format. Ordinary text and invalid documents remain readable as plain text. */
export function memoryKnowledgeOf(entry: Pick<MemoryEntry, 'body'>): MemoryKnowledge | undefined {
  if (!entry.body.startsWith('{'))
    return undefined
  try {
    const parsed = safeParse(knowledgeSchema, JSON.parse(entry.body))
    return parsed.success ? parsed.output : undefined
  }
  catch {
    return undefined
  }
}

/** Search excludes application origin ids, which identify a turn but do not describe a fact. */
export function memorySearchText(entry: MemoryEntry) {
  const knowledge = memoryKnowledgeOf(entry)
  if (!knowledge)
    return entry.body
  const content = knowledge.kind === 'lesson'
    ? [knowledge.situation, knowledge.mistake, knowledge.correction, knowledge.appliesWhen]
    : [knowledge.content]
  return [knowledge.kind, knowledge.topic, ...knowledge.tags, ...content, knowledge.evidence].join('\n')
}

/** Returns a new array ordered by category, topic, importance, last change, and id. Sources stay untouched. */
export function sortedMemoryEntries(entries: readonly MemoryEntry[]) {
  const priorities = { high: 2, normal: 1, low: 0 }
  return entries.map(entry => ({ entry, knowledge: memoryKnowledgeOf(entry) })).sort((a, b) => {
    const kind = MEMORY_KINDS.indexOf(a.knowledge?.kind ?? 'unclassified') - MEMORY_KINDS.indexOf(b.knowledge?.kind ?? 'unclassified')
    return kind
      || normalizeMemoryTag(a.knowledge?.topic ?? '').localeCompare(normalizeMemoryTag(b.knowledge?.topic ?? ''))
      || priorities[b.knowledge?.importance ?? 'normal'] - priorities[a.knowledge?.importance ?? 'normal']
      || b.entry.updatedAt - a.entry.updatedAt
      || a.entry.id.localeCompare(b.entry.id)
  }).map(({ entry }) => entry)
}
