import * as v from 'valibot'

import { formationScope } from './formation-contract-v1'

// Keep these request schemas in sync with the owner contract for memory-management/1.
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
export interface MemoryReference {
  item: string
  expectedRevision: number
}

export type MemoryKind = 'fact' | 'episode' | 'intention' | 'relationship'

export interface ManagedMemory {
  item: string
  revision: number
  currentRevision: number
  canCorrect?: boolean
  kind: MemoryKind
  classification: 'ordinary' | 'sensitive'
  value: string | null
  observedAt: number | null
  validFrom: number
  validTo: number | null
  current: boolean
  source: {
    type: 'conversation' | 'manual' | 'record' | 'restricted'
    status: 'available' | 'unavailable' | 'restricted'
    session?: string
    message?: string
    sourceRevision?: number
    quote?: string
  }
}

export interface ManagementQuery {
  view: 'current' | 'historical' | 'all'
  sort: 'newest' | 'oldest'
  pageSize: number
  cursor?: string
  filters?: { kind: MemoryKind }
}

export type ManagementAction
  = | ({ type: 'list' } & ManagementQuery)
    | ({ type: 'search', query: string, mode: 'keyword' | 'semantic' } & ManagementQuery)
    | { type: 'detail', item: string, revision: number }
    | { type: 'history', item: string, pageSize: number, sort: ManagementQuery['sort'], cursor?: string }
    | ({ type: 'correct', operation: string, text: string } & MemoryReference)
    | { type: 'forget', operation: string, selection: MemoryReference[] }
    | { type: 'status', operation: string }
    | { type: 'pending' | 'policy' }
    | { type: 'set-recall', operation: string, enabled: boolean, expectedPolicy: number }

export type ManagementStatus
  = | 'ok' | 'stale' | 'rejected' | 'pending' | 'committed' | 'forgotten'
    | 'unavailable' | 'overload' | 'cancelled'

export interface ManagementReceipt {
  operation: string
  status: 'pending' | 'committed' | 'forgotten'
  total: number
  completed: number
}

export interface ManagementPolicy {
  recallEnabled: boolean
  recallPermitted: boolean
  consent: boolean
  formationEnabled: boolean
  policyEpoch: number
  retention: { stagedSourceDays: 7, catalog: 'until-forgotten', configurable: false }
}

export interface ManagementReply {
  status: ManagementStatus
  items?: ManagedMemory[]
  item?: ManagedMemory
  nextCursor?: string
  state?: { catalog: number }
  policy?: ManagementPolicy
  receipt?: ManagementReceipt
  pending?: ManagementReceipt[]
}
