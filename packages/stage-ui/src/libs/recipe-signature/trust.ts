import type { RecipeToken } from '@proj-airi/core-agent'
import type { RecipeRevocationList } from '@proj-airi/server-sdk-shared'

import type { TrustedKeys } from './token'
import type { RecipeSigningKey } from './trusted-keys'

import { RecipeRevocationListSchema, recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import { payloadOf, proofOf } from './token'
import { keyRingOf } from './trusted-keys'

/** The last answers of Cloud that this device keeps. They also hold offline and after a sign-out. */
export interface RecipeTrust {
  keys: RecipeSigningKey[]
  /** The signed list of harmful recipes. */
  revocations?: RecipeToken
}

/** The keys that the build got from Cloud. A test and a build without the plugin `recipeSigningKeys` have none. */
const BUILD_KEYS: readonly RecipeSigningKey[] = Object.freeze(import.meta.env.RECIPE_SIGNING_KEYS ?? [])

/** Whether this client can verify a signature at all. */
export const CAN_VERIFY = BUILD_KEYS.length > 0

/** The keys that this client knows from its build and from the last answer of Cloud. */
export function clientKeysOf(trust: RecipeTrust | undefined) {
  return keyRingOf(BUILD_KEYS, trust?.keys ?? [])
}

/** The list of harmful recipes, or `undefined` for a list that no trusted key signed. A list of a revoked key goes too. */
export function revocationListOf(token: RecipeToken | undefined, trusted: TrustedKeys): RecipeRevocationList | undefined {
  return token && proofOf(token, recipeTokenTypes.revocations, trusted) === 'valid' ? payloadOf(token, RecipeRevocationListSchema) : undefined
}
