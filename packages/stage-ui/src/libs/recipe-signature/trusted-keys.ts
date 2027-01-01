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

/** Drops an entry that this version cannot read, so a later kind of key does not hide the others. */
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

/** The keys that the build got from Cloud. A test and a build without the plugin `recipeSigningKeys` have none. */
const BUILD_KEYS: readonly RecipeSigningKey[] = Object.freeze(import.meta.env.RECIPE_SIGNING_KEYS ?? [])
const NO_KEYS: readonly RecipeSigningKey[] = Object.freeze([])

/** Whether this client can verify a signature at all. */
export const CAN_VERIFY = BUILD_KEYS.length > 0

/** The keys that this client knows from its build and from the answers of Cloud. In `listed`, the oldest key comes first. */
export function clientKeysOf(listed = NO_KEYS): KeyRing {
  // The build says which key an id names. A list that gives the id another key changes nothing.
  const keys = [...BUILD_KEYS, ...listed.filter(key => !BUILD_KEYS.some(known => known.kid === key.kid && known.pub !== key.pub))]
  const revoked = new Set(keys.filter(isRevoked).map(key => key.kid))
  const trusted = new Map(BUILD_KEYS.filter(key => !revoked.has(key.kid)).map(key => [key.kid, key.pub]))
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
