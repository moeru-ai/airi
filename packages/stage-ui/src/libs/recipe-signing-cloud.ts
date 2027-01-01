import type { RecipeToken } from '@proj-airi/core-agent'

import type { RecipeTrust } from './recipe-signature'

import {
  recipeSignatureServiceGetRecipeRevocations,
  recipeSignatureServiceLookUpRecipeAuthors,
  recipeSignatureServiceRenewRecipeSignature,
  recipeSignatureServiceSignRecipe,
  recipeSigningKeyServiceListRecipeSigningKeys,
} from '@proj-airi/cloud-client'
import { RecipeIdSchema, RecipeTokenSchema } from '@proj-airi/server-sdk-shared'
import { chunk } from 'es-toolkit'
import { nanoid } from 'nanoid'

import * as v from 'valibot'

import { authedFetch } from './auth-fetch'
import { signingKeysSchema } from './recipe-signature'
import { getCloudUrl } from './server'

/** A slow request must not hold an import or the sign button. */
const REQUEST_TIMEOUT_MS = 10_000
/** Cloud answers this many authors in one request. */
const AUTHORS_PER_REQUEST = 100

const signedRecipeSchema = v.object({ token: RecipeTokenSchema })
const authorSchema = v.object({
  id: RecipeIdSchema,
  /** The current nickname. Absent after the deletion of the account. */
  name: v.nullish(v.string()),
  /** The URL of the profile picture. Absent for an account without one, and after the deletion of the account. */
  image: v.nullish(v.string()),
  /** Whether the author is the account that is signed in. */
  own: v.optional(v.boolean(), false),
})
const authorsSchema = v.object({ authors: v.array(authorSchema) })
const errorSchema = v.object({
  errors: v.pipe(v.array(v.object({
    code: v.string(),
    meta: v.optional(v.object({ caseId: v.optional(v.string()), reason: v.optional(v.string()) })),
  })), v.minLength(1)),
})

export type RecipeAuthor = v.InferOutput<typeof authorSchema>

/** A decision of an operator about a recipe, as the owner can name it when asking about it. */
export interface RecipeCase {
  caseId: string
  reason: string
}

interface RecipeSigningRequest {
  name: string
  /** The content hash. Cloud never gets the recipe itself. */
  content: string
  license: string
  /** Empty for a recipe without a copyright notice. */
  copyrightHolder: string
  /** The release that the recipe continues or comes from. Without it, Cloud starts a new recipe. */
  base?: RecipeToken
}

/** A block of the recipe: `revoked` for a harmful one, and `taken-down` for a copyright claim. */
export type RecipeRefusal = { state: 'revoked' | 'taken-down' } & RecipeCase

/**
 * What Cloud answered to a request for a signature.
 *
 * - `unknown-base`: Cloud has no record of the base.
 * - `failed`: no answer, or one that the client cannot read. Another request can succeed.
 */
type RecipeSigningAnswer = { state: 'signed', token: RecipeToken } | { state: 'unknown-base' | 'failed' } | RecipeRefusal

/** What Cloud answered to a request for a new signature of the same payload. `never-signed`: Cloud has no record of it. */
type RecipeRenewalAnswer = { state: 'signed', token: RecipeToken } | { state: 'never-signed' } | { state: 'failed' } | RecipeRefusal

const REFUSALS: Readonly<Record<string, RecipeRefusal['state']>> = { RECIPE_REVOKED: 'revoked', RECIPE_TAKEN_DOWN: 'taken-down' }

/** An answer in another form gives an empty result, and the caller then counts it as a failure. */
function failureOf(error: unknown): { code?: string, refusal?: RecipeRefusal } {
  const answer = v.safeParse(errorSchema, error)
  if (!answer.success)
    return {}
  const { code, meta } = answer.output.errors[0]!
  const state = REFUSALS[code]
  return { code, ...(state ? { refusal: { state, caseId: meta?.caseId ?? '', reason: meta?.reason ?? '' } } : {}) }
}

/**
 * The signing routes of AIRI Cloud, for the account that is signed in.
 *
 * It owns one session: the requests on their way, and the ids of the requests for a signature. {@link startSession} aborts
 * the requests of the account before. An answer that comes after that belongs to the other account, so it counts as a
 * failure.
 */
export class RecipeSigningCloud {
  private session = new AbortController()
  /** After a lost answer, the same request goes out with the same id, and Cloud answers with the same release. */
  private readonly requestIds = new Map<string, string>()

  startSession() {
    this.endSession()
    this.session = new AbortController()
  }

  endSession() {
    this.session.abort()
    this.requestIds.clear()
  }

  private requestOptions() {
    return {
      baseUrl: getCloudUrl(),
      fetch: authedFetch,
      signal: AbortSignal.any([this.session.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    }
  }

  /** Reads the public keys and the list of harmful recipes together, because a new list can have a new key. */
  async readTrust(): Promise<RecipeTrust> {
    const { signal } = this.session
    const options = { ...this.requestOptions(), throwOnError: true as const }
    const [keys, revocations] = await Promise.all([
      recipeSigningKeyServiceListRecipeSigningKeys(options),
      recipeSignatureServiceGetRecipeRevocations(options),
    ])
    signal.throwIfAborted()
    return { keys: v.parse(signingKeysSchema, keys.data).keys, revocations: v.parse(RecipeTokenSchema, revocations.data) }
  }

  /** The authors that Cloud knows. An id that it does not know is not in the answer. */
  async lookUpAuthors(ids: readonly string[]): Promise<RecipeAuthor[]> {
    const { signal } = this.session
    const options = { ...this.requestOptions(), throwOnError: true as const }
    const answers = await Promise.all(chunk([...ids], AUTHORS_PER_REQUEST).map(part => recipeSignatureServiceLookUpRecipeAuthors({ ...options, body: { ids: part } })))
    signal.throwIfAborted()
    return answers.flatMap(({ data }) => v.parse(authorsSchema, data).authors)
  }

  async renew(token: RecipeToken): Promise<RecipeRenewalAnswer> {
    const { signal } = this.session
    const { data, error, response } = await recipeSignatureServiceRenewRecipeSignature({ ...this.requestOptions(), body: { token } })
    if (signal.aborted)
      return { state: 'failed' }
    if (response?.status === 404)
      return { state: 'never-signed' }
    const answer = v.safeParse(signedRecipeSchema, data)
    if (answer.success && answer.output.token.payload === token.payload)
      return { state: 'signed', token: answer.output.token }
    return failureOf(error).refusal ?? { state: 'failed' }
  }

  /** `recipeId` is the id on this device. Two recipes with the same content then get two releases. */
  async sign(recipeId: string, request: RecipeSigningRequest): Promise<RecipeSigningAnswer> {
    const { signal } = this.session
    const key = JSON.stringify([recipeId, request])
    const requestId = this.requestIds.get(key) ?? nanoid()
    this.requestIds.set(key, requestId)
    const { data, error } = await recipeSignatureServiceSignRecipe({ ...this.requestOptions(), body: { requestId, ...request } })
    if (signal.aborted)
      return { state: 'failed' }
    const answer = v.safeParse(signedRecipeSchema, data)
    if (answer.success)
      return { state: 'signed', token: answer.output.token }

    const { code, refusal } = failureOf(error)
    if (code === 'INVALID_RECIPE_BASE')
      return { state: 'unknown-base' }
    return refusal ?? { state: 'failed' }
  }
}
