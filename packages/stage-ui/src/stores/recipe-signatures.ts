import type { Recipe, RecipeToken } from '@proj-airi/core-agent'

import type { RecipeFile } from '../libs/recipe-file'
import type { RecipeJudge } from '../libs/recipe-signature'
import type { RecipeAuthor, RecipeRefusal } from '../libs/recipe-signing-cloud'

import { errorMessageFrom } from '@moeru/std'
import { useIntervalFn } from '@vueuse/core'
import { isEqual } from 'es-toolkit'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import { RECIPE_SIGNATURES_FLAG } from '../libs/feature-flags'
import { CAN_VERIFY, fileSignatureViewOf, importedFieldsOf, needsNewSignature, publishedOf, recipeContentHash, signatureViewOf } from '../libs/recipe-signature'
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
export type RecipeSignResult = { state: 'signed' } | { state: 'failed' } | RecipeRefusal

/** A token after a request for a new signature. Without one, it is the token of before. */
interface RenewedToken {
  token: RecipeToken
  refusal?: RecipeRefusal
}

/**
 * The signatures of the recipes: when this window asks Cloud, and what it knows from the answers.
 *
 * State model:
 * - The keys and the list of harmful recipes live in `useRecipesStore().trust`, on the device. A refresh replaces them.
 * - `authors` and `lookUps` hold what this window asked about authors, and `refusals` the blocks that Cloud named. A
 *   sign-out or another account clears them.
 * - A signed-out client asks Cloud for nothing, and `judge` is absent.
 *
 * The leader window refreshes on a timer after {@link start}. A page and an import refresh too.
 */
export const useRecipeSignaturesStore = defineStore('recipe-signatures', () => {
  const auth = useAuthStore()
  const flags = useFeatureFlagsStore()
  const recipesStore = useRecipesStore()

  /** On `off`, the signature page closes. After `failed`, `flags.refresh` can succeed. */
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
  /**
   * Whether Cloud said who each author id is. Cloud also answers for an id that it does not know, and `authors` then has no
   * entry. Without an answer, nobody knows whether the account that is signed in is the author.
   */
  const lookUps = shallowRef<ReadonlyMap<string, 'answered' | 'failed'>>(new Map())
  const refused = shallowRef<ReadonlySet<string>>(new Set())
  /** The blocks that Cloud named when it refused a new signature, by the payload of the token. The list of this device can lack them. */
  const refusals = shallowRef<ReadonlyMap<string, RecipeRefusal>>(new Map())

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

  /** Asks who the authors are. After a failure, a page shows the names of the signatures. */
  async function lookUpAuthors(ids: readonly string[]) {
    if (!active.value || !ids.length)
      return
    const ended = (state: 'answered' | 'failed') => {
      // The account of an author id never changes, so an answer holds for the session, and a later failure keeps it.
      const open = ids.filter(id => lookUps.value.get(id) !== 'answered')
      lookUps.value = new Map([...lookUps.value, ...open.map(id => [id, state] as const)])
    }
    try {
      const found = await cloud.lookUpAuthors(ids)
      const next = new Map([...authors.value, ...found.map(author => [author.id, author] as const)])
      if (!isEqual(next, authors.value))
        authors.value = next
      ended('answered')
    }
    catch (error) {
      console.warn('[recipe-signatures] The nicknames of the authors did not load:', errorMessageFrom(error))
      ended('failed')
    }
  }

  /**
   * The requests for a new signature on their way, by the payload of the token. Everyone who needs one payload shares one
   * request. A new session starts without them, and the answers of the session before count as failures.
   */
  const renewals = new Map<string, Promise<RenewedToken>>()

  async function requestRenewal(token: RecipeToken, now: RecipeJudge): Promise<RenewedToken> {
    // Each recipe takes the answer only in place of the signature that it has now. Another device can send a newer one.
    const holders = recipesStore.recipes.flatMap(({ id, signed }) => signed?.payload === token.payload && needsNewSignature(signed, now) ? [{ id, over: signed }] : [])
    const answer = await cloud.renew(token)
    if (answer.state === 'failed')
      return { token }
    if (answer.state === 'signed') {
      refusals.value = new Map([...refusals.value].filter(([payload]) => payload !== token.payload))
      // The request ends after this write, so a page that reads the new recipes finds none that still needs one.
      await recipesStore.setSignatures(holders.map(holder => ({ ...holder, token: answer.token })))
        .catch(error => console.warn('[recipe-signatures] The new signature was not stored:', errorMessageFrom(error)))
      return { token: answer.token }
    }
    if (answer.state === 'never-signed') {
      refused.value = new Set([...refused.value, token.payload])
      return { token }
    }
    // The list of this device does not have the block yet. The note comes before the list, because a new list starts
    // `renew` again.
    refusals.value = new Map([...refusals.value, [token.payload, answer]])
    await refresh()
    return { token, refusal: answer }
  }

  /**
   * The token with a new signature, when only a leaked key signed it. Cloud signs a payload that it has a record of. A
   * payload that it never signed is forged, so {@link judge} refuses it from now on. For a blocked recipe, the token stays
   * as it is, and `refusal` has the block. After a refusal, only a press of the owner asks again in this session.
   */
  async function renewed(token: RecipeToken, pressed = false): Promise<RenewedToken> {
    const now = judge.value
    if (!active.value || !now || !needsNewSignature(token, now))
      return { token }
    const { payload } = token
    const refusal = refusals.value.get(payload)
    if (refusal && !pressed)
      return { token, refusal }
    const request = renewals.get(payload) ?? requestRenewal(token, now).finally(() => {
      if (renewals.get(payload) === request)
        renewals.delete(payload)
    })
    renewals.set(payload, request)
    return request
  }

  /**
   * Gives each recipe a new signature when only a leaked key signed it. The pages call it after each change of their recipes
   * or of the keys.
   */
  function renew(recipes: readonly Recipe[]) {
    const now = judge.value
    if (now)
      new Map(recipes.flatMap(({ signed }) => signed && needsNewSignature(signed, now) ? [[signed.payload, signed] as const] : [])).forEach(token => void renewed(token))
  }

  /** The block that covers a file now. The list can change while a file waits for the owner. */
  async function blockOf({ content, token }: RecipeFile) {
    return recipesStore.blockOfVersion({ content: await recipeContentHash(content), signed: token })
  }

  /** A page calls it before the import. A `block` refuses the import, and `kept` goes to `recipesStore.propose`. */
  async function inspect(file: RecipeFile) {
    await refresh()
    const renewal = file.token && await renewed(file.token)
    const view = await fileSignatureViewOf(file.content, renewal?.token, judge.value)
    return {
      standing: view.standing,
      kept: await importedFieldsOf(file.recipe, file.content, renewal?.token, view),
      // Cloud can know a block that the list of this device does not have yet. It answered about the signed content, so the
      // answer says nothing about a file that someone changed after the signature.
      block: await blockOf(file) ?? (view.standing === 'changed' ? undefined : renewal?.refusal),
    }
  }

  async function sign(saved: Recipe, terms: RecipeTerms): Promise<RecipeSignResult> {
    if (!active.value)
      return { state: 'failed' }
    const recipe = await recipesStore.describeSteps(saved)
    // A signature fits only the stored code. The code does the same as before, so the cards keep their approval mode.
    if (recipe !== saved) {
      const stored = await recipesStore.update(recipe.id, { module: recipe.module, keepsSessionMode: recipe.keepsSessionMode }, recipe.module)
      if (stored === 'gone' || stored === 'name-taken')
        return { state: 'failed' }
    }
    const { member, hash: content } = await publishedOf(recipe)
    if (!content)
      return { state: 'failed' }
    const renewal = recipe.signed && await renewed(recipe.signed, true)
    if (renewal?.refusal)
      return renewal.refusal
    const base = renewal?.token
    // Only a leaked key signed the base, and Cloud did not sign it again now. A signature without the base loses the
    // sources and the version of the recipe, so the owner tries again later.
    if (base && judge.value && needsNewSignature(base, judge.value))
      return { state: 'failed' }
    const before = await signatureViewOf({ ...recipe, signed: base }, judge.value)
    const request = { name: member.name, content, license: terms.license, copyrightHolder: terms.copyrightHolder ?? '' }

    // Cloud has a record of each release that it signed, so it decides whether it knows the base. The keys of this client
    // can be older than the base.
    let answer = await cloud.sign(recipe.id, { ...request, base: before.release && base })
    // Another server signed the base, or Cloud lost the record of an own release. The recipe then starts without it.
    if (answer.state === 'unknown-base' && (!before.confirmed || (before.release && authors.value.get(before.release.author.id)?.own)))
      answer = await cloud.sign(recipe.id, request)
    // The list of this device does not have the block yet. With the new list, the recipe stops now.
    if (answer.state === 'revoked')
      await refresh()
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
    lookUps.value = new Map([...lookUps.value, [after.release.author.id, 'answered']])
    // Another press sends the same request id, so Cloud answers with the same release after a failed write.
    const took = await recipesStore.setSignatures([{ id: recipe.id, token: answer.token, over: recipe.signed }]).catch((error) => {
      console.warn('[recipe-signatures] The signature was not stored:', errorMessageFrom(error))
    })
    return { state: took?.length ? 'signed' : 'failed' }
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
    lookUps.value = new Map()
    refused.value = new Set()
    refusals.value = new Map()
    renewals.clear()
  }, { flush: 'sync' })
  onScopeDispose(() => cloud.endSession())

  return {
    availability,
    available,
    signedIn,
    judge,
    authors,
    lookUps,
    refusals,
    refresh,
    lookUpAuthors,
    renew,
    blockOf,
    inspect,
    sign,
    start,
  }
})
