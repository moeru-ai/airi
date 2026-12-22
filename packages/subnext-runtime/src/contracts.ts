import type { InferOutput } from 'valibot'

import { defineInvokeEventa } from '@moeru/eventa'
import { array, finite, integer, literal, maxLength, maxValue, minLength, minValue, nullable, number, picklist, pipe, regex, strictObject, string, union } from 'valibot'

const identifier = pipe(string(), minLength(1), maxLength(256))
const scopeIdentifier = pipe(string(), minLength(1), maxLength(64), regex(/^[\w-]+$/iu))
const count = pipe(number(), integer(), minValue(0))
/** A snapshot of one explicit AIRI fact. Scope is its character id, or null for a general fact. */
export const sourceSchema = strictObject({
  id: identifier,
  scope: nullable(scopeIdentifier),
  summary: pipe(string(), maxLength(10_000)),
  text: pipe(string(), minLength(1), maxLength(1_000_000)),
})
export type MemorySource = InferOutput<typeof sourceSchema>

export const synchronizeSchema = strictObject({ sources: pipe(array(sourceSchema), maxLength(10_000)) })
export const authenticateSchema = strictObject({ token: pipe(string(), minLength(32), maxLength(512)), profileId: scopeIdentifier })
export const recallSchema = strictObject({
  persona: nullable(scopeIdentifier),
  query: pipe(string(), minLength(1), maxLength(4000)),
  budgetTokens: pipe(count, minValue(128), maxValue(4096)),
  budgetBytes: pipe(count, minValue(2048), maxValue(65_536)),
})
export type RecallRequest = InferOutput<typeof recallSchema>
export const explainSchema = union([
  strictObject({ persona: scopeIdentifier, scope: literal('own'), nodeId: identifier }),
  strictObject({ persona: nullable(scopeIdentifier), scope: literal('general'), nodeId: identifier }),
])
export type ExplainRequest = InferOutput<typeof explainSchema>

const provenanceSchema = strictObject({
  spanId: identifier,
  documentId: pipe(string(), maxLength(1024)),
  memoryId: identifier,
  start: count,
  end: count,
  text: string(),
})
export const evidenceSchema = strictObject({
  id: identifier,
  memoryIds: array(identifier),
  nodeId: identifier,
  text: string(),
  score: pipe(number(), finite()),
  provenance: array(provenanceSchema),
})
export type Evidence = InferOutput<typeof evidenceSchema>
export const scopedEvidenceSchema = strictObject({
  ...evidenceSchema.entries,
  scope: picklist(['own', 'general']),
})
export type ScopedEvidence = InferOutput<typeof scopedEvidenceSchema>
export const recallResultSchema = strictObject({ version: literal(1), hits: array(scopedEvidenceSchema) })
export type RecallResult = InferOutput<typeof recallResultSchema>
export const statusSchema = strictObject({ version: string(), documents: count, nodes: count, superseded: count })
export type RuntimeStatus = InferOutput<typeof statusSchema>

/** One authenticated connection belongs to one local AIRI profile until it closes. */
export const authenticate = defineInvokeEventa<{ version: 1 }, InferOutput<typeof authenticateSchema>>('airi:subnext:authenticate')
export const synchronize = defineInvokeEventa<RuntimeStatus[], InferOutput<typeof synchronizeSchema>>('airi:subnext:synchronize')
export const recall = defineInvokeEventa<RecallResult, RecallRequest>('airi:subnext:recall')
export const explain = defineInvokeEventa<string, ExplainRequest>('airi:subnext:explain')
