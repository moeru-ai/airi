import type { Recipe, RecipeContent } from '@proj-airi/core-agent'

import { decisionTargetsOf, publishedNameOf, sharedContentOf } from '../recipe-content'
import { readRecipeMember } from '../recipe-member'

/** What a recipe does, with what this device keeps to tell what the recipe is outside it. */
export type KeptRecipe = RecipeContent & Pick<Recipe, 'signed' | 'publishedName' | 'file'>

/** The canonical JSON of RFC 8785. Throws for a value that JSON cannot hold, because it has no one form. */
function canonicalJson(value: unknown): string {
  if (typeof value === 'string') {
    if (/\p{Surrogate}/u.test(value))
      throw new TypeError('A text of the recipe has a lone surrogate.')
    return JSON.stringify(value)
  }
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : 1)
    return `{${entries.map(([key, item]) => `${canonicalJson(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  throw new TypeError('The recipe has a value that JSON cannot hold.')
}

/**
 * The content hash of the `recipe` member of a file, by version 1 of the rule in
 * `docs/ai/adr/2026-12-31-recipe-signatures.md`. The rule also covers the format and the version of the file, which this
 * app reads and writes in one form only.
 *
 * A content without a canonical form has no hash, for example a text with a lone surrogate.
 *
 * Do not change this rule. Cloud never has the content, so it cannot compute a stored hash again. A new rule needs a new
 * version in the result.
 *
 * @example
 * await recipeContentHash({ name: 'Water' })
 * // => '1:sha512:…'
 */
export async function recipeContentHash(member: object): Promise<string | undefined> {
  let text
  try {
    text = new TextEncoder().encode(canonicalJson({ format: 'airi-recipe', version: 1, recipe: member }))
  }
  catch {
    return undefined
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', text))
  return `1:sha512:${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/** The `recipe` member that this device writes for a recipe. */
function writtenMemberOf(recipe: KeptRecipe): { name: string } {
  return { ...sharedContentOf(recipe), name: publishedNameOf(recipe) }
}

/** The content hash of a recipe as this device writes it into a file. */
export function recipeHashOf(recipe: KeptRecipe): Promise<string | undefined> {
  return recipeContentHash(writtenMemberOf(recipe))
}

/**
 * What a recipe is outside this device: the `recipe` member of its file, and the content hash of that member. The
 * export, a signature, and the list of harmful recipes all read it here, so they mean the same content.
 *
 * An unchanged recipe keeps the member of the file that brought it, also with the keys that this version does not know.
 */
export async function publishedOf(recipe: KeptRecipe): Promise<{ member: { name: string }, hash: string | undefined }> {
  const member = writtenMemberOf(recipe)
  const hash = await recipeContentHash(member)
  // The hash `stored` can come from a backup or another device, so it says nothing until the member reads as this content.
  // An import drops the answers that lead to recipes that the device lacks. The ones that the recipe has tell which.
  const read = recipe.file?.stored === hash ? readRecipeMember(recipe.file?.member, decisionTargetsOf(recipe.decision)) : undefined
  if (!recipe.file || !read || await recipeHashOf(read) !== hash)
    return { member, hash }
  return { member: recipe.file.member, hash: await recipeContentHash(recipe.file.member) }
}
