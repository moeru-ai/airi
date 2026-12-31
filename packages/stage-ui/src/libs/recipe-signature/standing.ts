import type { Recipe, RecipeContent, RecipeSignature, RecipeToken } from '@proj-airi/core-agent'
import type { RecipeRelease, RecipeRevocation } from '@proj-airi/server-sdk-shared'

import type { SignedFileMembers } from './content-hash'
import type { TokenProof, TrustedKeys } from './token'
import type { KeyRing } from './trusted-keys'

import { recipeTokenTypes } from '@proj-airi/server-sdk-shared'

import { recipeContentHash, recipeHashOf } from './content-hash'
import { headersOf, proofOf, releaseOf } from './token'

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
const proofs = new WeakMap<TrustedKeys, Map<string, TokenProof>>()

function releaseProofOf(token: RecipeToken, trusted: TrustedKeys): TokenProof {
  const known = proofs.get(trusted) ?? new Map<string, TokenProof>()
  proofs.set(trusted, known)
  const key = JSON.stringify(token)
  const proof = known.get(key) ?? proofOf(token, recipeTokenTypes.release, trusted)
  known.set(key, proof)
  return proof
}

async function viewOf(token: RecipeToken | undefined, judge: RecipeJudge | undefined, isSigned: (release: RecipeRelease) => Promise<boolean>): Promise<RecipeSignatureView> {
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

/** Whether a recipe still does what its signed version did. */
export async function isAsSigned(recipe: RecipeContent & Pick<Recipe, 'signed'>): Promise<boolean> {
  return recipe.signed !== undefined && recipe.signed.stored === await recipeHashOf(recipe)
}

/** What the owner can know about the signature of a stored recipe. */
export function signatureViewOf(recipe: RecipeContent & Pick<Recipe, 'signed'>, judge: RecipeJudge | undefined) {
  return viewOf(recipe.signed?.token, judge, () => isAsSigned(recipe))
}

/** What the owner can know about the signature of a file, before the import. */
export function fileSignatureViewOf(members: SignedFileMembers & { recipe: { name: string } }, token: RecipeToken | undefined, judge: RecipeJudge | undefined) {
  return viewOf(token, judge, async release => release.name === members.recipe.name && release.content === await recipeContentHash(members))
}

/** Whether only a leaked key signed a token. Cloud signs its payload again when it has a record of it. */
export function needsNewSignature(token: RecipeToken, judge: RecipeJudge): boolean {
  return releaseProofOf(token, judge.trusted) === 'untrusted'
    && !judge.refused.has(token.payload)
    && headersOf(token).some(({ header }) => judge.revoked.has(header.kid))
}

/** The signature that a recipe gets for the content that it has now. */
export async function signatureOf(recipe: RecipeContent, token: RecipeToken): Promise<RecipeSignature | undefined> {
  const stored = await recipeHashOf(recipe)
  return stored === undefined ? undefined : { token, stored }
}

/**
 * The signature that a recipe keeps from its file. `member` is the `recipe` member as the file has it.
 *
 * - A forged signature goes.
 * - A changed recipe keeps the signature of its original, so a later signature of the owner can name the original.
 * - Otherwise the recipe keeps the signature. It also keeps `member` when this device cannot write that member again.
 */
export async function importedSignatureOf(recipe: RecipeContent, member: object, token: RecipeToken | undefined, view: RecipeSignatureView): Promise<RecipeSignature | undefined> {
  if (!token || view.standing === 'invalid')
    return undefined
  if (view.standing === 'changed' && view.release)
    return { token, stored: view.release.content }
  const signed = await signatureOf(recipe, token)
  // Without a readable token, the name in the file is the only record of the signed name.
  const writes = view.release !== undefined && signed?.stored === view.release.content
  return signed && !writes ? { ...signed, file: member } : signed
}

/**
 * A recipe under another name that this device gives it, because another recipe has its name. The author signed the
 * recipe under the old name, so the new name is no change of the recipe.
 */
export async function renamedRecipe(recipe: Recipe, name: string): Promise<Recipe> {
  const renamed = { ...recipe, name }
  const stored = await isAsSigned(recipe) ? await recipeHashOf(renamed) : undefined
  return recipe.signed && stored !== undefined ? { ...renamed, signed: { ...recipe.signed, stored } } : renamed
}

/** The revocation that covers a content or the token that it has. A content without a token has only its hash. */
async function coveringRevocationOf(revocations: readonly RecipeRevocation[], token: RecipeToken | undefined, contentHash: () => Promise<string | undefined>) {
  const release = token && releaseOf(token)
  const known = release === 'newer' ? undefined : release
  const targets = {
    release: revocations.some(({ scope }) => scope === 'release') ? await contentHash() : undefined,
    recipe: known?.recipeId,
    author: known?.author.id,
  }
  return revocations.find(({ scope, target }) => targets[scope] === target)
}

/** The revocation that covers a stored recipe. The name that this device gave it does not hide a blocked content. */
export function revocationOf(revocations: readonly RecipeRevocation[], recipe: RecipeContent & Pick<Recipe, 'signed'>) {
  return coveringRevocationOf(revocations, recipe.signed?.token, async () => {
    const release = await isAsSigned(recipe) ? releaseOf(recipe.signed!.token) : undefined
    return release && release !== 'newer' ? release.content : recipeHashOf(recipe)
  })
}

/** The revocation that covers a file, before the import. */
export function fileRevocationOf(revocations: readonly RecipeRevocation[], members: SignedFileMembers, token: RecipeToken | undefined) {
  return coveringRevocationOf(revocations, token, () => recipeContentHash(members))
}
