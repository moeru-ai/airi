import type { RecipeToken } from '@proj-airi/core-agent'
import type { RecipeRevocationList } from '@proj-airi/server-sdk-shared'

import type { TrustedKeys } from './token'
import type { RecipeSigningKey } from './trusted-keys'

import { RecipeRevocationListSchema, recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import { payloadOf, proofOf } from './token'

/** The last answers of Cloud that this device keeps. They also hold offline and after a sign-out. */
export interface RecipeTrust {
  keys: RecipeSigningKey[]
  /** The signed list of harmful recipes. */
  revocations?: RecipeToken
}

/** The list of harmful recipes, or `undefined` for a list that no trusted key signed. A list of a revoked key goes too. */
export function revocationListOf(token: RecipeToken | undefined, trusted: TrustedKeys): RecipeRevocationList | undefined {
  return token && proofOf(token, recipeTokenTypes.revocations, trusted) === 'valid' ? payloadOf(token, RecipeRevocationListSchema) : undefined
}
