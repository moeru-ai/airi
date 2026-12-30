import type { FormationAdmission, FormationControl, FormationHealth, FormationReceipt, FormationScope } from './formation-contract'
import type { FormationPause } from './formation-lifecycle'
import type { FormationReceiptQuery, FormationReconcile } from './formation-reconcile'
import type { ManagementRequest, ManagementResult } from './management-contract'

import * as v from 'valibot'

const id = v.pipe(v.string(), v.regex(/^[\w-]{1,96}$/u))
const time = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(16_384))
const term = v.pipe(v.string(), v.minLength(1), v.maxLength(160))
const span = v.tuple([time, time])

export const scopeSchema = v.strictObject({
  user: id,
  character: v.union([id, v.literal('*')]),
})

const sourceSchema = v.strictObject({
  event: id,
  session: id,
  turn: id,
  at: time,
  text,
  roles: v.optional(v.strictObject({ speaker: v.optional(id), addressee: v.optional(id) })),
})

const entitySchema = v.strictObject({
  id,
  name: term,
  aliases: v.pipe(v.array(term), v.maxLength(8)),
  span,
})

export const relationSchema = v.strictObject({
  from: id,
  to: id,
  predicate: v.picklist(['participated-in', 'located-at', 'responsible-for', 'member-of', 'mentor', 'knows', 'role', 'prefers']),
  span,
})

export const revisionSchema = v.strictObject({
  operation: id,
  item: id,
  expected: time,
  at: time,
  closedAt: v.optional(time),
  kind: v.picklist(['fact', 'episode', 'intention', 'relationship']),
  classification: v.picklist(['ordinary', 'sensitive']),
  source: sourceSchema,
  quote: span,
  claim: v.optional(v.strictObject({
    subject: id,
    predicate: term,
    polarity: v.picklist(['positive', 'negative']),
    object: v.optional(term),
  })),
  entities: v.optional(v.pipe(v.array(entitySchema), v.maxLength(12))),
  relations: v.optional(v.pipe(v.array(relationSchema), v.maxLength(12))),
  episode: v.optional(v.strictObject({
    setting: v.optional(id),
    activity: v.optional(id),
    participants: v.pipe(v.array(id), v.maxLength(12)),
    sequence: v.pipe(v.array(span), v.maxLength(32)),
    outcome: v.optional(span),
    eventIdentity: v.optional(id),
    eventDate: v.optional(v.strictObject({ date: v.pipe(v.string(), v.isoDate()), span })),
  })),
  intention: v.optional(v.strictObject({
    due: time,
    expires: time,
    state: v.picklist(['pending', 'fulfilled', 'expired', 'cancelled']),
  })),
})

const routeSchema = v.strictObject({
  protocol: v.picklist(['chat', 'responses', 'gemini']),
  provider: id,
  model: term,
  endpoint: v.pipe(v.string(), v.maxLength(512)),
  tokenizer: id,
})

export const authoritySchema = v.strictObject({
  scope: scopeSchema,
  global: v.boolean(),
  policy: time,
  deletion: time,
  catalog: time,
  routeEpoch: time,
  generation: v.pipe(time, v.minValue(1)),
  session: id,
  turn: id,
  request: id,
  attempt: id,
  route: routeSchema,
  deadline: v.pipe(v.number(), v.finite()),
})

export const recallSchema = v.strictObject({
  authority: authoritySchema,
  query: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  asOf: v.optional(time),
  claim: v.optional(v.strictObject({
    subject: id,
    predicate: term,
    polarity: v.optional(v.picklist(['positive', 'negative'])),
    object: v.optional(term),
  })),
  association: v.optional(v.strictObject({
    anchor: term,
    via: relationSchema.entries.predicate,
    terminal: term,
  })),
  abstain: v.optional(v.boolean()),
  v5: v.optional(v.strictObject({
    now: time,
    queryId: id,
    observedAt: time,
    roles: v.optional(sourceSchema.entries.roles),
    context: v.pipe(v.array(v.strictObject({
      id,
      text: v.pipe(text, v.maxLength(1024)),
      observedAt: time,
      roles: v.optional(sourceSchema.entries.roles),
    })), v.maxLength(4)),
    history: v.optional(v.strictObject({ asOf: v.optional(time) })),
    captureBody: v.optional(v.pipe(v.string(), v.maxLength(131_072))),
    m3: v.optional(v.strictObject({
      version: v.literal('m3/1'),
      mode: v.picklist(['automatic', 'deliberate']),
    })),
  })),
})

export type Scope = v.InferOutput<typeof scopeSchema>
export type Revision = v.InferOutput<typeof revisionSchema>
export type Recall = v.InferOutput<typeof recallSchema>
export type Authority = v.InferOutput<typeof authoritySchema>
export type Route = Authority['route']
export type Relation = v.InferOutput<typeof relationSchema>
export type Span = [number, number]

export interface State {
  catalog: number
  policy: number
  deletion: number
  routeEpoch: number
  generation: number
}

export interface Evidence {
  scope: Scope
  item: string
  revision: number
  event: string
  span: Span
  quote: string
  rank: number
  claim?: Revision['claim']
  temporal?: { observedAt: number, validFrom: number, validTo: number | null, eventDate?: string }
}

export interface Proof {
  terminal: Evidence
  connection?: Evidence
}

export type EmptyReason
  = | 'intentional-abstention' | 'ambiguous' | 'no-relevant-evidence' | 'restricted'
    | 'deadline' | 'overload' | 'worker-unavailable' | 'invalid-scope' | 'stale-revision'
    | 'route-invalidation' | 'token-authority-unavailable' | 'final-egress-unavailable'
    | 'cancelled' | 'internal-failure'

export interface PreparedCapture {
  baseDigest: string
  body: string
  bodyDigest: string
  tokenizer: string
  baseTokens: number
  totalTokens: number
}

export interface RecallTrace {
  status: string
  stage: string
  timingsMs: Record<string, number | null>
  trace?: unknown
}

export interface RecallDecision {
  version: 'm3/1'
  intent: 'contextual' | 'deliberate' | 'historical' | 'episode' | 'mutation' | 'none'
  reference: 'resolved' | 'ambiguous' | 'ungrounded' | 'not-required'
  reason: 'evidence' | 'no-relevant-evidence' | 'clarification-required' | 'mutation-intent' | 'no-intent' | 'unavailable'
}

export type RecallResult
  = | { status: 'attachable', authority: Authority, evidence: Proof[], capture?: PreparedCapture, trace?: RecallTrace, decision?: RecallDecision }
    | { status: EmptyReason, trace?: RecallTrace, decision?: RecallDecision }

export interface RecallContext {
  scope: Scope
  global: boolean
  session: string
  turn: string
  request: string
  attempt: string
  route: Route
  deadline: number
}

export type Fault = 'native-hold' | 'fts-hold' | 'interpret-hold' | 'hydrate-hold' | 'validation-hold' | 'packing-hold' | 'authorization-hold' | 'episode-hold' | 'serialize-hold' | 'crash' | 'transaction-crash' | 'transaction-failure'

export type Operation
  = | { type: 'recall', input: Recall, fault?: Fault }
    | { type: 'write', scope: Scope, input: Revision, promote?: true, fault?: 'transaction-crash' }
    | { type: 'forget', scope: Scope, item: string }
    | { type: 'vault-read', scope: Scope, item: string }
    | { type: 'policy', globalEnabled: boolean }
    | { type: 'route' }
    | { type: 'audit', rebuild?: true }
    | { type: 'backup', name: string }
    | { type: 'restore', name: string }
    | { type: 'formation-admit', input: FormationAdmission }
    | { type: 'formation-control', input: FormationControl }
    | { type: 'formation-pause', input: FormationPause }
    | { type: 'formation-reconcile', input: FormationReconcile, fault?: 'transaction-crash' }
    | { type: 'formation-receipt', input: FormationReceiptQuery }
    | { type: 'formation-step', fault?: 'transaction-crash' | 'native-hold' }
    | { type: 'formation-status', operation: string }
    | { type: 'formation-health' }
    | { type: 'formation-epochs', scope: FormationScope }
    | { type: 'history-index-step', scope: Scope }
    | { type: 'management', input: ManagementRequest, fault?: 'transaction-crash' | 'transaction-failure' }
    | { type: 'shutdown' }

/** A fatal owner operation must revoke authority until its process exit is confirmed. */
export function closesOwnerOnFailure(type: Operation['type']): boolean {
  return type === 'management' || type === 'formation-reconcile' || type === 'formation-control'
    || type === 'formation-pause' || type === 'forget' || type === 'restore' || type === 'shutdown'
}

export interface MutationResult { state: State, revision?: number }
export interface Audit {
  integrity: string
  foreignKeyErrors: number
  items: number
  projections: number
  vectors: number
  projectionErrors: number
  deletions: number
  schema: number
}

export type OperationResult = RecallResult | MutationResult | Audit | { local: Revision | undefined }
  | { state: State, receipt: FormationReceipt } | { state: State, formation: FormationHealth }
  | { state: State, epochs: { authorizationEpoch: number, consentEpoch: number, enabled: boolean, paused: boolean } }
  | { state: State, historyIndexed: boolean } | { state: State, management: ManagementResult }

export function isMemoryScope(scope: Scope): boolean {
  return v.is(scopeSchema, scope)
}

export function authorityFailure(authority: Authority, state: State): EmptyReason | undefined {
  if (authority.generation !== state.generation)
    return 'worker-unavailable'
  if (authority.routeEpoch !== state.routeEpoch)
    return 'route-invalidation'
  if (authority.policy !== state.policy || authority.deletion !== state.deletion)
    return 'restricted'
  if (authority.catalog !== state.catalog)
    return 'stale-revision'
  if (performance.timeOrigin + performance.now() >= authority.deadline)
    return 'deadline'
}
