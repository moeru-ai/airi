import type { Revision, Span, State } from './contracts'

import * as v from 'valibot'

import { revisionSchema } from './contracts'
import { formationScope } from './formation-contract'

export const managementVersion = 'memory-management/1' as const
export const managementLimits = { pageSize: 50, selection: 16, semanticCandidates: 200, workMs: 1500, exitMs: 2000, forgetWatchdogMs: 4000 } as const

const id = v.pipe(v.string(), v.regex(/^[\w-]{1,96}$/u))
const time = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const revision = v.pipe(time, v.minValue(1))
const common = {
  version: v.literal(managementVersion),
  scope: formationScope,
  authorizationEpoch: revision,
  consentEpoch: revision,
}
const mutation = { operation: id, confirmed: v.literal(true) }
const kind = v.picklist(['fact', 'episode', 'intention', 'relationship'])
const classification = v.picklist(['ordinary', 'sensitive'])
const page = {
  sort: v.picklist(['newest', 'oldest']),
  pageSize: v.pipe(revision, v.maxValue(managementLimits.pageSize)),
  cursor: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(1024))),
}
const catalog = {
  ...page,
  view: v.picklist(['current', 'historical', 'all']),
  filters: v.optional(v.strictObject({
    kind: v.optional(kind),
    classification: v.optional(classification),
    observedFrom: v.optional(time),
    observedTo: v.optional(time),
    session: v.optional(id),
  })),
}
export const managementRequestSchema = v.variant('type', [
  v.strictObject({ ...common, ...catalog, type: v.literal('list') }),
  v.strictObject({ ...common, ...catalog, type: v.literal('search'), query: v.pipe(v.string(), v.minLength(1), v.maxLength(256)), mode: v.picklist(['keyword', 'semantic']) }),
  v.strictObject({ ...common, ...catalog, type: v.literal('export'), confirmed: v.literal(true) }),
  v.strictObject({ ...common, ...page, type: v.literal('history'), item: id }),
  v.strictObject({ ...common, type: v.literal('detail'), item: id, revision }),
  v.strictObject({ ...common, ...mutation, type: v.literal('correct'), item: id, expectedRevision: revision, text: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)) }),
  v.strictObject({ ...common, ...mutation, type: v.literal('forget'), selection: v.pipe(v.array(v.strictObject({ item: id, expectedRevision: revision })), v.minLength(1), v.maxLength(managementLimits.selection)) }),
  v.strictObject({ ...common, type: v.literal('status'), operation: id }),
  v.strictObject({ ...common, type: v.literal('pending') }),
  v.strictObject({ ...common, type: v.literal('policy') }),
  v.strictObject({ ...common, ...mutation, type: v.literal('set-recall'), enabled: v.boolean(), expectedPolicy: time }),
  v.strictObject({ ...common, ...mutation, type: v.literal('restore') }),
])

export type ManagementRequest = v.InferOutput<typeof managementRequestSchema>
export type ManagementPageRequest = Extract<ManagementRequest, { type: 'list' | 'search' | 'export' | 'history' }>
export type ManagementMutation = Extract<ManagementRequest, { type: 'correct' | 'forget' | 'set-recall' }>

export interface ManagementSource {
  type: 'conversation' | 'manual' | 'record' | 'restricted'
  status: 'available' | 'unavailable' | 'restricted'
  event?: string
  session?: string
  turn?: string
  message?: string
  sourceRevision?: number
  span?: Span
  quote?: string
}

export interface ManagementItem {
  item: string
  revision: number
  currentRevision: number
  kind: Revision['kind']
  classification: Revision['classification']
  value: string | null
  observedAt: number | null
  validFrom: number
  validTo: number | null
  current: boolean
  source: ManagementSource
  canCorrect?: boolean
  qualifier?: string
  claim?: Revision['claim']
  eventDate?: string
  intention?: Revision['intention']
}

export interface ManagementReceipt {
  operation: string
  status: 'pending' | 'committed' | 'forgotten'
  completed: number
  total: number
  item?: string
  revision?: number
  duplicate?: true
}

export interface ManagementPolicy {
  consent: boolean
  formationEnabled: boolean
  recallEnabled: boolean
  recallPermitted: boolean
  authorizationEpoch: number
  consentEpoch: number
  policyEpoch: number
  retention: { stagedSourceDays: 7, catalog: 'until-forgotten', configurable: false }
}

export interface ManagementResult {
  status: 'ok' | 'stale' | 'rejected' | 'pending' | 'committed' | 'forgotten' | 'unavailable' | 'overload' | 'cancelled'
  state?: State
  reason?: string
  items?: ManagementItem[]
  item?: ManagementItem
  nextCursor?: string
  receipt?: ManagementReceipt
  pending?: ManagementReceipt[]
  policy?: ManagementPolicy
  exportVersion?: 'memory-catalog/1'
  truncated?: true
}

const stateSchema = v.strictObject({ catalog: time, policy: time, deletion: time, routeEpoch: time, generation: revision })
const sourceSchema = v.strictObject({
  type: v.picklist(['conversation', 'manual', 'record', 'restricted']),
  status: v.picklist(['available', 'unavailable', 'restricted']),
  event: v.optional(id),
  session: v.optional(id),
  turn: v.optional(id),
  message: v.optional(id),
  sourceRevision: v.optional(revision),
  span: v.optional(v.tuple([time, time])),
  quote: v.optional(v.pipe(v.string(), v.maxLength(16384))),
})
const itemSchema = v.strictObject({
  item: id,
  revision,
  currentRevision: revision,
  kind,
  classification,
  value: v.nullable(v.pipe(v.string(), v.maxLength(16384))),
  observedAt: v.nullable(time),
  validFrom: time,
  validTo: v.nullable(time),
  current: v.boolean(),
  source: sourceSchema,
  canCorrect: v.optional(v.boolean()),
  qualifier: v.optional(v.pipe(v.string(), v.maxLength(160))),
  claim: revisionSchema.entries.claim,
  eventDate: v.optional(v.pipe(v.string(), v.isoDate())),
  intention: revisionSchema.entries.intention,
})
const receiptSchema = v.strictObject({
  operation: id,
  status: v.picklist(['pending', 'committed', 'forgotten']),
  completed: v.pipe(time, v.maxValue(managementLimits.selection)),
  total: v.pipe(revision, v.maxValue(managementLimits.selection)),
  item: v.optional(id),
  revision: v.optional(revision),
  duplicate: v.optional(v.literal(true)),
})
const policySchema = v.strictObject({
  consent: v.boolean(),
  formationEnabled: v.boolean(),
  recallEnabled: v.boolean(),
  recallPermitted: v.boolean(),
  authorizationEpoch: revision,
  consentEpoch: revision,
  policyEpoch: time,
  retention: v.strictObject({ stagedSourceDays: v.literal(7), catalog: v.literal('until-forgotten'), configurable: v.literal(false) }),
})

/** The supervisor checks owner replies before exposing them to the trusted application boundary. */
export const managementResultSchema = v.strictObject({
  status: v.picklist(['ok', 'stale', 'rejected', 'pending', 'committed', 'forgotten', 'unavailable', 'overload', 'cancelled']),
  state: v.optional(stateSchema),
  reason: v.optional(v.pipe(v.string(), v.maxLength(96))),
  items: v.optional(v.pipe(v.array(itemSchema), v.maxLength(managementLimits.pageSize))),
  item: v.optional(itemSchema),
  nextCursor: v.optional(v.pipe(v.string(), v.maxLength(1024))),
  receipt: v.optional(receiptSchema),
  pending: v.optional(v.pipe(v.array(receiptSchema), v.maxLength(managementLimits.selection))),
  policy: v.optional(policySchema),
  exportVersion: v.optional(v.literal('memory-catalog/1')),
  truncated: v.optional(v.literal(true)),
})
