import type { Recipe, RecipeContent } from '@proj-airi/core-agent'

import { publishedNameOf, sharedContentOf } from '../recipe-content'

/** The members of a recipe file that its signature covers. */
export interface SignedFileMembers {
  format: 'airi-recipe'
  version: 1
  /** The member as the file has it, also with the keys that this version does not know. */
  recipe: object
}

/** What a recipe does, with what this device keeps to tell what the recipe is outside it. */
export type KeptRecipe = RecipeContent & Pick<Recipe, 'signed' | 'renamed' | 'file'>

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
 * The content hash of a recipe file, by version 1 of the rule in `docs/ai/adr/2026-12-31-recipe-signatures.md`.
 *
 * A content without a canonical form has no hash, for example a text with a lone surrogate.
 *
 * Do not change this rule. Cloud never has the content, so it cannot compute a stored hash again. A new rule needs a new
 * version in the result.
 *
 * @example
 * await recipeContentHash({ format: 'airi-recipe', version: 1, recipe: { name: 'Water' } })
 * // => '1:sha512:…'
 */
export async function recipeContentHash({ format, version, recipe }: SignedFileMembers): Promise<string | undefined> {
  let text
  try {
    text = new TextEncoder().encode(canonicalJson({ format, version, recipe }))
  }
  catch {
    return undefined
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', text))
  return `1:sha512:${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`
}

function hashOfMember(recipe: object) {
  return recipeContentHash({ format: 'airi-recipe', version: 1, recipe })
}

/** The `recipe` member that this device writes for a recipe. */
function writtenMemberOf(recipe: KeptRecipe): { name: string } {
  return { ...sharedContentOf(recipe), name: publishedNameOf(recipe) }
}

/** The content hash of a recipe as this device writes it into a file. */
export function recipeHashOf(recipe: KeptRecipe): Promise<string | undefined> {
  return hashOfMember(writtenMemberOf(recipe))
}

/**
 * What a recipe is outside this device: the `recipe` member of its file, and the content hash of that member. The
 * export, a signature, and the list of harmful recipes all read it here, so they mean the same content.
 *
 * An unchanged recipe keeps the member of the file that brought it, also with the keys that this version does not know.
 */
export async function publishedOf(recipe: KeptRecipe): Promise<{ member: { name: string }, hash: string | undefined }> {
  const member = writtenMemberOf(recipe)
  const hash = await hashOfMember(member)
  if (!recipe.file || recipe.file.stored !== hash)
    return { member, hash }
  return { member: recipe.file.member, hash: await hashOfMember(recipe.file.member) }
}
