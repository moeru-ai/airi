import type { RecipeToken } from '@proj-airi/core-agent'

import type { PublicKeys } from './token'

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

function isEndorsed({ kid, pub, endorsement }: RecipeSigningKey, trusted: PublicKeys) {
  if (!endorsement || proofOf(endorsement, recipeTokenTypes.key, trusted) !== 'valid')
    return false
  const named = payloadOf(endorsement, RecipeKeyEndorsementSchema)?.key
  return named?.kid === kid && named.pub === pub
}

export interface KeyRing {
  /** The keys of the build, and each key that a trusted key endorses. No key gets its trust through a revoked one. */
  trusted: PublicKeys
  /**
   * The keys of Cloud that say themselves that they leaked. A token that only such a key signed needs a new signature. Until
   * then, a block by the id of the recipe or of the author still finds it.
   */
  revoked: PublicKeys
}

/** The keys that the build got from Cloud. A test and a build without the plugin `recipeSigningKeys` have none. */
const BUILD_KEYS: readonly RecipeSigningKey[] = Object.freeze(import.meta.env.RECIPE_SIGNING_KEYS ?? [])
const NO_KEYS: readonly RecipeSigningKey[] = Object.freeze([])

/** A client without the keys of Cloud hides the signatures. */
export const CAN_VERIFY = BUILD_KEYS.some(key => !key.revocation)

/** The public keys of `roots`, and each key of `listed` that one of them or a key before it endorses. An id names one key. */
function endorsedKeysOf(roots: readonly RecipeSigningKey[], listed: readonly RecipeSigningKey[]): Map<string, string> {
  const keys = new Map(roots.map(key => [key.kid, key.pub]))
  // Each round can add a key that endorses the next one.
  for (let found = true; found;) {
    const next = listed.find(key => !keys.has(key.kid) && isEndorsed(key, keys))
    found = next !== undefined
    if (next)
      keys.set(next.kid, next.pub)
  }
  return keys
}

/** The keys that this client knows from its build and from the answers of Cloud. In `listed`, the oldest key comes first. */
export function clientKeysOf(listed = NO_KEYS): KeyRing {
  const known = endorsedKeysOf(BUILD_KEYS, listed)
  // Another key under a known id says nothing about the known one, so its revocation counts for nothing.
  const revoked = new Map([...BUILD_KEYS, ...listed].filter(key => known.get(key.kid) === key.pub && isRevoked(key)).map(key => [key.kid, key.pub]))
  const isTrustable = (key: RecipeSigningKey) => !revoked.has(key.kid)
  // The build takes a revocation from Cloud without a check, so a build key with one is never a root, also when it proves nothing.
  return { trusted: endorsedKeysOf(BUILD_KEYS.filter(key => !key.revocation && isTrustable(key)), listed.filter(isTrustable)), revoked }
}
