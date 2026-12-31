import type { RecipeToken } from '@proj-airi/core-agent'

import type { TrustedKeys } from './token'

import { RecipeKeyEndorsementSchema, RecipeKeyRevocationSchema, recipeSigningAlgorithm, RecipeTokenSchema, recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

import { payloadOf, proofOf } from './token'

const signingKeySchema = v.object({
  kid: v.string(),
  alg: v.literal(recipeSigningAlgorithm),
  pub: v.string(),
  revocation: v.nullish(RecipeTokenSchema),
  endorsement: v.nullish(RecipeTokenSchema),
})

/** A public key as Cloud lists it. The keys of the build have no tokens. */
export type RecipeSigningKey = v.InferOutput<typeof signingKeySchema>

/** The list of keys. An entry that this version does not know leaves, and the others stay. */
export const signingKeysSchema = v.pipe(
  v.object({ issuer: v.string(), keys: v.array(v.unknown()) }),
  v.transform(({ issuer, keys }) => ({ issuer, keys: keys.filter((key): key is RecipeSigningKey => v.is(signingKeySchema, key)) })),
)

/** Whether a key says itself that it leaked. Only the key can say so, so the thief of one key cannot revoke another. */
function isRevoked({ kid, pub, revocation }: RecipeSigningKey) {
  return Boolean(revocation)
    && proofOf(revocation as RecipeToken, recipeTokenTypes.keyRevocation, new Map([[kid, pub]])) === 'valid'
    && payloadOf(revocation as RecipeToken, RecipeKeyRevocationSchema)?.kid === kid
}

/** Whether a trusted key names this key as its successor. */
function isEndorsed({ kid, pub, endorsement }: RecipeSigningKey, trusted: TrustedKeys) {
  if (!endorsement || proofOf(endorsement, recipeTokenTypes.key, trusted) !== 'valid')
    return false
  const named = payloadOf(endorsement, RecipeKeyEndorsementSchema)?.key
  return named?.kid === kid && named.pub === pub
}

export interface KeyRing {
  /** The keys of the build, and each key that a trusted key endorses. No key gets its trust through a revoked one. */
  trusted: TrustedKeys
  /** The ids of the keys that say themselves that they leaked. A token that only such a key signed needs a new signature. */
  revoked: ReadonlySet<string>
}

/** The keys as this client knows them. `listed` is the last answer of Cloud, the oldest key first. */
export function keyRingOf(build: readonly RecipeSigningKey[], listed: readonly RecipeSigningKey[]): KeyRing {
  // The build says which key an id names. A list that gives the id another key changes nothing.
  const keys = [...build, ...listed.filter(key => !build.some(known => known.kid === key.kid && known.pub !== key.pub))]
  const revoked = new Set(keys.filter(isRevoked).map(key => key.kid))
  const trusted = new Map(build.filter(key => !revoked.has(key.kid)).map(key => [key.kid, key.pub]))
  const waiting = listed.filter(key => !revoked.has(key.kid) && !trusted.has(key.kid))
  // Each round can trust a key that endorses the next one.
  for (let found = true; found;) {
    const next = waiting.find(key => !trusted.has(key.kid) && isEndorsed(key, trusted))
    found = next !== undefined
    if (next)
      trusted.set(next.kid, next.pub)
  }
  return { trusted, revoked }
}
