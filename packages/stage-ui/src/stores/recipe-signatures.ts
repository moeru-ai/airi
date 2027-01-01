import type { Recipe, RecipeToken } from '@proj-airi/core-agent'

import type { RecipeFile } from '../libs/recipe-file'
import type { RecipeJudge } from '../libs/recipe-signature'
import type { RecipeAuthor, RecipeCase } from '../libs/recipe-signing-cloud'

import { errorMessageFrom } from '@moeru/std'
import { useIntervalFn } from '@vueuse/core'
import { isEqual } from 'es-toolkit'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import { RECIPE_SIGNATURES_FLAG } from '../libs/feature-flags'
import { CAN_VERIFY, fileSignatureViewOf, importedFieldsOf, needsNewSignature, publishedOf, recipeContentHash, revocationOf, signatureViewOf } from '../libs/recipe-signature'
import { RecipeSigningCloud } from '../libs/recipe-signing-cloud'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useRecipesStore } from './recipes'

/** How often the leader window reads the list of harmful recipes, as often as the sync of the display models. */
const REFRESH_INTERVAL_MS = 10 * 60 * 1000

/** The terms of a signature that the author picks. Without a holder, the recipe has no copyright notice. */
export interface RecipeTerms {
  license: string
  copyrightHolder?: string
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
 * The signatures of the recipes: when this window asks Cloud, and what it knows from the answers.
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

  const cloud = new RecipeSigningCloud()
  let refreshing: Promise<void> | undefined

  /** Reads the keys and the list of harmful recipes again. After a failure, the stored ones stay in effect. */
  function refresh(): Promise<void> {
    if (!active.value)
      return Promise.resolve()
    refreshing ??= cloud.readTrust()
      .then(answer => recipesStore.setTrust(answer))
      .catch(error => console.warn('[recipe-signatures] The keys and the blocks did not load:', errorMessageFrom(error)))
      .finally(() => refreshing = undefined)
    return refreshing
  }

  /** Asks for the current nicknames of authors. After a failure, a page shows the names of the signatures. */
  async function lookUpAuthors(ids: readonly string[]) {
    if (!active.value || !ids.length)
      return
    try {
      const found = await cloud.lookUpAuthors(ids)
      const next = new Map([...authors.value, ...found.map(author => [author.id, author] as const)])
      if (!isEqual(next, authors.value))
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
    const answer = await cloud.renew(token)
    if (answer !== 'never-signed')
      return answer ?? token
    refused.value = new Set([...refused.value, token.payload])
    return token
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
    const view = await fileSignatureViewOf(file.content, token, judge.value)
    return {
      standing: view.standing,
      kept: await importedFieldsOf(file.recipe, file.content, token, view),
      revocation: revocationOf(recipesStore.revocations, await recipeContentHash(file.content), token, recipesStore.keyRing.trusted),
    }
  }

  async function sign(recipe: Recipe, terms: RecipeTerms): Promise<RecipeSignResult> {
    const { member, hash: content } = await publishedOf(recipe)
    if (!active.value || !content)
      return { state: 'failed' }
    const base = recipe.signed && await renewed(recipe.signed)
    // Only a leaked key signed the base, and Cloud did not sign it again now. A signature without the base loses the
    // sources and the version of the recipe, so the owner tries again later.
    if (base && judge.value && needsNewSignature(base, judge.value))
      return { state: 'failed' }
    const before = await signatureViewOf({ ...recipe, signed: base }, judge.value)
    const request = { name: member.name, content, license: terms.license, copyrightHolder: terms.copyrightHolder ?? '' }

    // Cloud has a record only of a release that one of its keys signed.
    let answer = await cloud.sign(recipe.id, { ...request, base: before.confirmed ? base : undefined })
    // After Cloud lost the record of a release, its author starts a new recipe with the same content.
    if (answer.state === 'unknown-base' && before.release && authors.value.get(before.release.author.id)?.own)
      answer = await cloud.sign(recipe.id, request)
    if (answer.state === 'revoked' || answer.state === 'taken-down')
      return answer
    if (answer.state !== 'signed')
      return { state: 'failed' }

    const signed = { ...recipe, signed: answer.token }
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
    const took = await recipesStore.setSignature(recipe.id, answer.token, recipe.signed).catch((error) => {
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
    cloud.startSession()
    authors.value = new Map()
    refused.value = new Set()
  }, { flush: 'sync' })
  onScopeDispose(() => cloud.endSession())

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
