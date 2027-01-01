import type { RecipeToken } from '@proj-airi/core-agent'
import type { RecipeRevocation, RecipeRevocationList } from '@proj-airi/server-sdk-shared'

import type { PublicKeys } from './token'
import type { KeyRing, RecipeSigningKey } from './trusted-keys'

import { RecipeRevocationListSchema, recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import { payloadOf, proofOf } from './token'
import { clientKeysOf } from './trusted-keys'

const NO_REVOCATIONS: readonly RecipeRevocation[] = Object.freeze([])

/** The last answers of Cloud that this device keeps. They also hold offline and after a sign-out. */
export interface RecipeTrust {
  keys: RecipeSigningKey[]
  /** The signed list of harmful recipes. */
  revocations?: RecipeToken
}

/** The list of harmful recipes, or `undefined` for a list that no trusted key signed. A list of a revoked key goes too. */
export function revocationListOf(token: RecipeToken | undefined, trusted: PublicKeys): RecipeRevocationList | undefined {
  return token && proofOf(token, recipeTokenTypes.revocations, trusted) === 'valid' ? payloadOf(token, RecipeRevocationListSchema) : undefined
}

/** What the stored answers of Cloud prove. */
export interface VerifiedTrust {
  keyRing: KeyRing
  /** The harmful recipes. */
  revocations: readonly RecipeRevocation[]
}

export function verifiedTrustOf(trust: RecipeTrust | undefined): VerifiedTrust {
  const keyRing = clientKeysOf(trust?.keys)
  return { keyRing, revocations: revocationListOf(trust?.revocations, keyRing.trusted)?.records ?? NO_REVOCATIONS }
}
