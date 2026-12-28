import * as v from 'valibot'

import { formationScope, formationVersion } from './formation-contract'

const epoch = v.pipe(v.number(), v.safeInteger(), v.minValue(1))

export const formationPauseSchema = v.strictObject({
  version: v.literal(formationVersion),
  scope: formationScope,
  consentEpoch: epoch,
  authorizationEpoch: epoch,
})

export type FormationPause = v.InferOutput<typeof formationPauseSchema>
