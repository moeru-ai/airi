import type { Recipe, RecipeToken } from '@proj-airi/core-agent'
import type { RecipeRelease, RecipeRevocation } from '@proj-airi/server-sdk-shared'

import type { KeptRecipe } from './content-hash'
import type { PublicKeys, TokenProof } from './token'
import type { VerifiedTrust } from './trust'
import type { KeyRing } from './trusted-keys'

import { RecipeReleaseSchema, recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

import { publishedOf, recipeContentHash, recipeHashOf } from './content-hash'
import { headersOf, payloadOf, proofOf, releaseOf } from './token'

/**
 * What the owner can know about the signature of a recipe. An earlier one of these wins over a later one.
 *
 * - `unsigned`: nobody signed it.
 * - `newer`: only a later version of the app reads the signature.
 * - `invalid`: the signature does not hold, so the author is unknown.
 * - `changed`: the content differs from the signed one.
 * - `unchecked`: the owner is signed out, so nothing verified the signature.
 * - `foreign`: another server signed it, or this client does not know the key yet.
 * - `valid`: the author signed this content.
 */
export type RecipeStanding = 'unsigned' | 'newer' | 'invalid' | 'changed' | 'unchecked' | 'foreign' | 'valid'

export interface RecipeSignatureView {
  standing: RecipeStanding
  /** What the token says. Absent without a token, for a token of a later form, and for an invalid one. */
  release?: RecipeRelease
  /** Whether a trusted key signed the release. It also holds for a changed recipe, so its author is known. */
  confirmed: boolean
}

/** What a signed-in client judges a signature with. A signed-out client has none. */
export interface RecipeJudge extends KeyRing {
  /** The payloads of the tokens that Cloud says it never signed. */
  refused: ReadonlySet<string>
}

/** A verification takes some milliseconds, and the pages judge every recipe again after each change of one. */
const proofs = new WeakMap<PublicKeys, Map<string, TokenProof>>()

function releaseProofOf(token: RecipeToken, trusted: PublicKeys): TokenProof {
  const known = proofs.get(trusted) ?? new Map<string, TokenProof>()
  proofs.set(trusted, known)
  const key = JSON.stringify(token)
  const proof = known.get(key) ?? proofOf(token, recipeTokenTypes.release, trusted)
  known.set(key, proof)
  return proof
}

async function viewOf(token: RecipeToken | undefined, judge: RecipeJudge | undefined, isSigned: (release: RecipeRelease) => boolean | Promise<boolean>): Promise<RecipeSignatureView> {
  if (!token)
    return { standing: 'unsigned', confirmed: false }
  const release = releaseOf(token)
  if (release === 'newer')
    return { standing: 'newer', confirmed: false }
  const proof = judge && releaseProofOf(token, judge.trusted)
  if (!release || proof === 'invalid' || judge?.refused.has(token.payload))
    return { standing: 'invalid', confirmed: false }
  const confirmed = proof === 'valid'
  if (!await isSigned(release))
    return { standing: 'changed', release, confirmed }
  if (!judge)
    return { standing: 'unchecked', release, confirmed }
  return { standing: confirmed ? 'valid' : 'foreign', release, confirmed }
}

/** Whether a release names this content. Nothing else that a backup or another device says can pass a changed recipe as signed. */
function covers(release: RecipeRelease, { member, hash }: { member: { name: string }, hash: string | undefined }) {
  return release.content === hash && release.name === member.name
}

/** What the owner can know about the signature of a stored recipe. */
export function signatureViewOf(recipe: KeptRecipe, judge: RecipeJudge | undefined) {
  return viewOf(recipe.signed, judge, async release => covers(release, await publishedOf(recipe)))
}

/** What the owner can know about the signature of a file, before the import. */
export function fileSignatureViewOf(member: { name: string }, token: RecipeToken | undefined, judge: RecipeJudge | undefined) {
  return viewOf(token, judge, async release => covers(release, { member, hash: await recipeContentHash(member) }))
}

/**
 * What leaves the device with a recipe: the `recipe` member of its file, and the signature while it fits that member. A
 * signature that nothing verified yet goes along, so a signed-out owner can pass the recipe on, and another client
 * verifies it.
 */
export async function passedOnOf(recipe: KeptRecipe, judge: RecipeJudge | undefined): Promise<{ member: { name: string }, signature?: RecipeToken }> {
  const published = await publishedOf(recipe)
  const { member } = published
  const { standing } = await viewOf(recipe.signed, judge, release => covers(release, published))
  // This version cannot read a newer release. The recipe passes on as it came, and a later version of the app verifies it.
  const fits = standing === 'newer' ? member === recipe.file?.member : standing === 'valid' || standing === 'unchecked' || standing === 'foreign'
  return { member, ...(fits ? { signature: recipe.signed } : {}) }
}

/** Whether only a leaked key signed a token. Cloud signs its payload again when it has a record of it. */
export function needsNewSignature(token: RecipeToken, judge: RecipeJudge): boolean {
  return releaseProofOf(token, judge.trusted) === 'untrusted'
    && !judge.refused.has(token.payload)
    && headersOf(token).some(({ header }) => judge.revoked.has(header.kid))
}

/**
 * What a recipe keeps from its file: the signature, and `member`, the `recipe` member as the file has it.
 *
 * - A forged signature goes.
 * - A changed recipe keeps the signature of its original, so a later signature of the owner can name the original.
 * - The recipe keeps `member` only when this device writes another one for it, or cannot read what the author signed.
 */
export async function importedFieldsOf(recipe: KeptRecipe, member: { name: string }, token: RecipeToken | undefined, view: RecipeSignatureView): Promise<Pick<Recipe, 'signed' | 'file'>> {
  const stored = await recipeHashOf(recipe)
  const writes = view.standing !== 'newer' && stored === await recipeContentHash(member)
  return {
    ...(token && view.standing !== 'invalid' ? { signed: token } : {}),
    ...(stored === undefined || writes ? {} : { file: { member, stored } }),
  }
}

const releaseIdsSchema = v.pick(RecipeReleaseSchema, ['recipeId', 'author'])

/** One version of a recipe as a list of blocks can name it: by its content hash, or by the ids in its signature. */
export interface RecipeVersionMark {
  content?: string
  signed?: RecipeToken
}

export async function versionMarkOf(recipe: KeptRecipe): Promise<RecipeVersionMark> {
  return { content: (await publishedOf(recipe)).hash, signed: recipe.signed }
}

/**
 * The revocation that covers one version of a recipe.
 *
 * Anyone can write a token with the ids of another recipe, so the ids count only when a key of Cloud proves them. A leaked
 * key proves them too. Otherwise a blocked recipe runs again after its key leaked.
 */
export function revocationOf({ revocations, keyRing: { trusted, revoked } }: VerifiedTrust, { content, signed }: RecipeVersionMark): RecipeRevocation | undefined {
  // A release with a content hash of a later rule still names its recipe and its author.
  const ids = signed && payloadOf(signed, releaseIdsSchema)
  const named = ids && revocations.find(({ scope, target }) => (scope === 'recipe' && target === ids.recipeId) || (scope === 'author' && target === ids.author.id))
  if (named && [trusted, revoked].some(keys => releaseProofOf(signed!, keys) === 'valid'))
    return named
  return revocations.find(({ scope, target }) => scope === 'release' && target === content)
}

/** The revocation that covers one of `versions`, in their order. A version can be one that no record holds. */
export async function blockOf(trust: VerifiedTrust, versions: readonly KeptRecipe[]): Promise<RecipeRevocation | undefined> {
  // Most lists are empty, and then no recipe needs its hash.
  if (!trust.revocations.length)
    return undefined
  for (const version of versions) {
    const block = revocationOf(trust, await versionMarkOf(version))
    if (block)
      return block
  }
  return undefined
}
