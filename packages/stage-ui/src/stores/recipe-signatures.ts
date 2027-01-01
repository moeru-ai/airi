import type { Recipe, RecipeToken } from '@proj-airi/core-agent'

import type { RecipeFile } from '../libs/recipe-file'
import type { RecipeJudge } from '../libs/recipe-signature'

import { errorMessageFrom } from '@moeru/std'
import {
  recipeSignatureServiceGetRecipeRevocations,
  recipeSignatureServiceLookUpRecipeAuthors,
  recipeSignatureServiceRenewRecipeSignature,
  recipeSignatureServiceSignRecipe,
  recipeSigningKeyServiceListRecipeSigningKeys,
} from '@proj-airi/cloud-client'
import { RecipeIdSchema, RecipeTokenSchema } from '@proj-airi/server-sdk-shared'
import { useIntervalFn } from '@vueuse/core'
import { chunk, isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import * as v from 'valibot'

import { authedFetch } from '../libs/auth-fetch'
import { RECIPE_SIGNATURES_FLAG } from '../libs/feature-flags'
import { CAN_VERIFY, fileRevocationOf, fileSignatureViewOf, importedFieldsOf, needsNewSignature, publishedOf, signatureViewOf, signingKeysSchema } from '../libs/recipe-signature'
import { getCloudUrl } from '../libs/server'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useRecipesStore } from './recipes'

/** A slow Cloud request must not hold an import or the sign button. */
const REQUEST_TIMEOUT_MS = 10_000
/** How often the leader window reads the list of harmful recipes, as often as the sync of the display models. */
const REFRESH_INTERVAL_MS = 10 * 60 * 1000
/** Cloud answers this many authors in one request. */
const AUTHORS_PER_REQUEST = 100

const signedRecipeSchema = v.object({ token: RecipeTokenSchema })
const authorSchema = v.object({
  id: RecipeIdSchema,
  /** The current nickname. Absent after the deletion of the account. */
  name: v.nullish(v.string()),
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

/** The terms of a signature that the author picks. Without a holder, the recipe has no copyright notice. */
export interface RecipeTerms {
  license: string
  copyrightHolder?: string
}

/** A decision of an operator about a recipe, as the owner can name it when asking about it. */
export interface RecipeCase {
  caseId: string
  reason: string
}

/**
 * What a press on the sign button did.
 *
 * - `signed`: the recipe has its signature.
 * - `revoked`: Cloud refused, because the recipe is harmful.
 * - `taken-down`: Cloud refused, because of a copyright claim.
 * - `failed`: the network, Cloud, or the storage of the device failed, or the recipe got another signature meanwhile.
 *   Another press can succeed.
 */
export type RecipeSignResult = { state: 'signed' } | { state: 'failed' } | ({ state: 'revoked' | 'taken-down' } & RecipeCase)

/**
 * The signatures of the recipes: the requests to Cloud, and what this window knows from their answers.
 *
 * State model:
 * - The keys and the list of harmful recipes live in `useRecipesStore().trust`, on the device. A refresh replaces them.
 * - `authors` holds the current nicknames that this window asked for. A sign-out or another account clears it.
 * - A signed-out client asks Cloud for nothing, and `judge` is absent.
 *
 * The leader window refreshes on a timer after {@link start}. A page and an import refresh too.
 */
export const useRecipeSignaturesStore = defineStore('recipe-signatures', () => {
  const auth = useAuthStore()
  const flags = useFeatureFlagsStore()
  const recipesStore = useRecipesStore()

  /**
   * Whether this client shows signatures.
   *
   * - `on`: the pages show them.
   * - `off`: the account does not have the feature, or the build has no public keys and can verify nothing.
   * - `loading`: the session or the feature policy of the account did not answer yet.
   * - `failed`: the feature policy did not load. `flags.refresh` can succeed later.
   */
  const availability = computed(() => {
    if (!CAN_VERIFY)
      return 'off'
    if (flags.isEnabled(RECIPE_SIGNATURES_FLAG.key))
      return 'on'
    if (flags.loading || !auth.sessionRestored)
      return 'loading'
    return flags.error ? 'failed' : 'off'
  })
  const available = computed(() => availability.value === 'on')
  const signedIn = computed(() => auth.isAuthenticated && auth.hasCredentials)
  const active = computed(() => available.value && signedIn.value)

  const authors = shallowRef<ReadonlyMap<string, RecipeAuthor>>(new Map())
  const refused = shallowRef<ReadonlySet<string>>(new Set())

  const judge = computed<RecipeJudge | undefined>(() => signedIn.value ? { ...recipesStore.keyRing, refused: refused.value } : undefined)

  // A session change starts a new controller. An answer to a request of the session before belongs to another account.
  let session = new AbortController()

  function requestOptions() {
    return {
      baseUrl: getCloudUrl(),
      fetch: authedFetch,
      signal: AbortSignal.any([session.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    }
  }

  let refreshing: Promise<void> | undefined

  async function readTrust() {
    const { signal } = session
    const options = { ...requestOptions(), throwOnError: true as const }
    const [keys, revocations] = await Promise.all([
      recipeSigningKeyServiceListRecipeSigningKeys(options),
      recipeSignatureServiceGetRecipeRevocations(options),
    ])
    const answer = { keys: v.parse(signingKeysSchema, keys.data).keys, revocations: v.parse(RecipeTokenSchema, revocations.data) }
    if (!signal.aborted)
      await recipesStore.setTrust(answer)
  }

  /** Reads the keys and the list of harmful recipes again. After a failure, the stored ones stay in effect. */
  function refresh(): Promise<void> {
    if (!active.value)
      return Promise.resolve()
    refreshing ??= readTrust()
      .catch(error => console.warn('[recipe-signatures] The keys and the blocks did not load:', errorMessageFrom(error)))
      .finally(() => refreshing = undefined)
    return refreshing
  }

  /** Asks for the current nicknames of authors. After a failure, a page shows the names of the signatures. */
  async function lookUpAuthors(ids: readonly string[]) {
    if (!active.value || !ids.length)
      return
    const { signal } = session
    try {
      const answers = await Promise.all(chunk([...ids], AUTHORS_PER_REQUEST).map(part => recipeSignatureServiceLookUpRecipeAuthors({ ...requestOptions(), body: { ids: part }, throwOnError: true })))
      const found = answers.flatMap(({ data }) => v.parse(authorsSchema, data).authors)
      const next = new Map([...authors.value, ...found.map(author => [author.id, author] as const)])
      if (!signal.aborted && !isEqual(next, authors.value))
        authors.value = next
    }
    catch (error) {
      console.warn('[recipe-signatures] The nicknames of the authors did not load:', errorMessageFrom(error))
    }
  }

  /**
   * The token with a new signature, when only a leaked key signed it. Cloud signs a payload that it has a record of. A
   * payload that it never signed is forged, so {@link judge} refuses it from now on.
   */
  async function renewed(token: RecipeToken): Promise<RecipeToken> {
    if (!active.value || !judge.value || !needsNewSignature(token, judge.value))
      return token
    const { data, response } = await recipeSignatureServiceRenewRecipeSignature({ ...requestOptions(), body: { token } })
    if (response?.status === 404)
      refused.value = new Set([...refused.value, token.payload])
    const answer = v.safeParse(signedRecipeSchema, data)
    return answer.success && answer.output.token.payload === token.payload ? answer.output.token : token
  }

  /** Gives a stored recipe a new signature when only a leaked key signed it. */
  async function renew(recipe: Recipe) {
    if (!recipe.signed)
      return
    const token = await renewed(recipe.signed)
    if (token !== recipe.signed)
      await recipesStore.setSignature(recipe.id, token, recipe.signed)
  }

  /**
   * Judges a recipe file before the import, with the newest list of harmful recipes. `kept` is what the recipe keeps of
   * the file after the import, and `revocation` the block that refuses the import.
   */
  async function inspect(file: RecipeFile) {
    await refresh()
    const token = file.token && await renewed(file.token)
    const members = { format: 'airi-recipe' as const, version: 1 as const, recipe: file.content }
    const view = await fileSignatureViewOf(members, token, judge.value)
    return {
      standing: view.standing,
      kept: await importedFieldsOf(file.recipe, file.content, token, view),
      revocation: await fileRevocationOf(recipesStore.revocations, members, token, recipesStore.keyRing.trusted),
    }
  }

  /** The request id of each signature that this window asked for. After a lost answer, the same request gets the same release. */
  const requestIds = new Map<string, string>()

  async function requestSignature(recipeId: string, request: { name: string, content: string, license: string, copyrightHolder: string, base?: RecipeToken }) {
    const key = JSON.stringify([recipeId, request])
    const requestId = requestIds.get(key) ?? nanoid()
    requestIds.set(key, requestId)
    const { data, error } = await recipeSignatureServiceSignRecipe({ ...requestOptions(), body: { requestId, ...request } })
    const answer = v.safeParse(signedRecipeSchema, data)
    const failure = v.safeParse(errorSchema, error)
    return { token: answer.success ? answer.output.token : undefined, failure: failure.success ? failure.output.errors[0] : undefined }
  }

  /** Signs what a recipe is now, with the account that is signed in. The recipe keeps the new signature. */
  async function sign(recipe: Recipe, terms: RecipeTerms): Promise<RecipeSignResult> {
    const { member, hash: content } = await publishedOf(recipe)
    if (!active.value || !content)
      return { state: 'failed' }
    const { signal } = session
    const base = recipe.signed && await renewed(recipe.signed)
    // Only a leaked key signed the base, and Cloud did not sign it again now. A signature without the base loses the
    // sources and the version of the recipe, so the owner tries again later.
    if (base && judge.value && needsNewSignature(base, judge.value))
      return { state: 'failed' }
    const before = await signatureViewOf({ ...recipe, signed: base }, judge.value)
    const request = { name: member.name, content, license: terms.license, copyrightHolder: terms.copyrightHolder ?? '' }

    // Cloud has a record only of a release that one of its keys signed.
    let { token, failure } = await requestSignature(recipe.id, { ...request, base: before.confirmed ? base : undefined })
    // After Cloud lost the record of a release, its author starts a new recipe with the same content.
    if (failure?.code === 'INVALID_RECIPE_BASE' && before.release && authors.value.get(before.release.author.id)?.own)
      ({ token, failure } = await requestSignature(recipe.id, request))

    if (failure?.code === 'RECIPE_REVOKED' || failure?.code === 'RECIPE_TAKEN_DOWN')
      return { state: failure.code === 'RECIPE_REVOKED' ? 'revoked' : 'taken-down', caseId: failure.meta?.caseId ?? '', reason: failure.meta?.reason ?? '' }
    if (!token || signal.aborted)
      return { state: 'failed' }

    const signed = { ...recipe, signed: token }
    // The answer can have a key that Cloud made for this signature.
    if ((await signatureViewOf(signed, judge.value)).standing === 'foreign')
      await refresh()
    const after = await signatureViewOf(signed, judge.value)
    if (after.standing !== 'valid' || !after.release) {
      console.warn('[recipe-signatures] Cloud answered with a signature that does not fit the recipe.')
      return { state: 'failed' }
    }
    authors.value = new Map([...authors.value, [after.release.author.id, { ...after.release.author, own: true }]])
    // Another press sends the same request id, so Cloud answers with the same release after a failed write.
    const took = await recipesStore.setSignature(recipe.id, token, recipe.signed).catch((error) => {
      console.warn('[recipe-signatures] The signature was not stored:', errorMessageFrom(error))
      return false
    })
    return { state: took ? 'signed' : 'failed' }
  }

  let started = false
  /** Starts the refresh on a timer. Each window with chats calls it, and only the leader sends requests. */
  function start(isLeader: () => boolean) {
    if (started)
      return
    started = true
    const run = () => {
      if (isLeader())
        void refresh()
    }
    watch(active, run, { immediate: true })
    useIntervalFn(run, REFRESH_INTERVAL_MS)
  }

  // A sync flush clears the account before any request of the new session runs.
  watch([() => auth.sessionVersion, () => auth.user?.id, signedIn], () => {
    session.abort()
    session = new AbortController()
    authors.value = new Map()
    refused.value = new Set()
    requestIds.clear()
  }, { flush: 'sync' })
  onScopeDispose(() => session.abort())

  return {
    availability,
    available,
    signedIn,
    judge,
    authors,
    refresh,
    lookUpAuthors,
    renew,
    inspect,
    sign,
    start,
  }
})
