import * as v from 'valibot'

import { formationScope, formationVersion } from './formation-contract'

const id = v.pipe(v.string(), v.regex(/^[\w-]{1,96}$/u))
const epoch = v.pipe(v.number(), v.safeInteger(), v.minValue(1))
const hash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u))
const common = { version: v.literal(formationVersion), operation: id, scope: formationScope, consentEpoch: epoch, authorizationEpoch: epoch }
const source = v.strictObject({ message: id, revision: epoch })
export const formationReconcileSchema = v.variant('type', [
  v.strictObject({ ...common, type: v.literal('delete-sources'), sources: v.pipe(v.array(source), v.minLength(1), v.maxLength(64)) }),
  v.strictObject({ ...common, type: v.literal('replace-source'), message: id, revision: epoch, replacement: v.strictObject({ message: id, revision: epoch, sha256: hash }) }),
  v.strictObject({ ...common, type: v.literal('delete-session') }),
  v.strictObject({ ...common, type: v.literal('forget'), item: id, expectedRevision: epoch }),
  v.strictObject({ ...common, type: v.literal('withdraw') }),
  v.strictObject({ ...common, type: v.literal('pause') }),
])
export const formationReceiptQuerySchema = v.strictObject({ scope: formationScope, operation: id })
export type FormationReconcile = v.InferOutput<typeof formationReconcileSchema>
export type FormationReceiptQuery = v.InferOutput<typeof formationReceiptQuerySchema>
