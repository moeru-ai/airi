import * as v from 'valibot'

export const formationVersion = 'airi-formation/1'
export const formationLimits = { items: 64, bytes: 131072, sourceBytes: 4096, attempts: 3, admissionMs: 250, stepMs: 500, exitMs: 2000 } as const
const id = v.pipe(v.string(), v.regex(/^[\w-]{1,96}$/u))
const epoch = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const version = v.literal(formationVersion)
export const formationScope = v.strictObject({ user: id, character: id, session: id })
const authority = { scope: formationScope, consentEpoch: epoch, authorizationEpoch: epoch }
export const committedTurnSchema = v.strictObject({
  version,
  operation: id,
  ...authority,
  turn: id,
  userMessage: v.strictObject({ id, revision: epoch, at: epoch, contentRef: id, sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)) }),
  assistantMessage: v.strictObject({ id, revision: epoch, at: epoch }),
  completion: v.picklist(['committed', 'streaming', 'interrupted', 'regenerating', 'partial-transcript', 'persistence-failed']),
  mode: v.picklist(['durable', 'ephemeral', 'task']),
  classification: v.picklist(['ordinary', 'sensitive', 'disallowed']),
  intent: v.picklist(['observe', 'correct']),
})
export const formationAdmissionSchema = v.strictObject({ event: committedTurnSchema, content: v.pipe(v.string(), v.maxLength(4096)) })
export const formationControlSchema = v.variant('type', [
  v.strictObject({ version, type: v.literal('select'), ...authority, enabled: v.boolean() }),
  v.strictObject({ version, type: v.literal('delete-source'), ...authority, message: id, revision: epoch }),
  v.strictObject({ version, type: v.literal('forget'), ...authority, item: id, expectedRevision: epoch }),
])
export type FormationScope = v.InferOutput<typeof formationScope>
export type CommittedTurn = v.InferOutput<typeof committedTurnSchema>
export type FormationAdmission = v.InferOutput<typeof formationAdmissionSchema>
export type FormationControl = v.InferOutput<typeof formationControlSchema>
export type FormationStatus = 'queued' | 'committed' | 'equivalent' | 'deferred' | 'rejected' | 'stale' | 'forgotten'
export interface FormationReceipt {
  status: FormationStatus
  reason: string
  operation?: string
  item?: string
  revision?: number
  duplicate?: true
}
export interface FormationHealth {
  queued: number
  bytes: number
  committed: number
  equivalent: number
  rejected: number
  deferred: number
  stale: number
  retries: number
  accepting: boolean
}
