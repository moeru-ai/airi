import type { RecipeContent } from '@proj-airi/core-agent'

import { sharedContentOf } from '../recipe-content'

/** The members of a recipe file that its signature covers. */
export interface SignedFileMembers {
  format: 'airi-recipe'
  version: 1
  /** The member as the file has it, also with the keys that this version does not know. */
  recipe: object
}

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

/** The content hash of a recipe as this device writes it into a file, with the name `name`. */
export function recipeHashOf(recipe: RecipeContent, name = recipe.name): Promise<string | undefined> {
  return recipeContentHash({ format: 'airi-recipe', version: 1, recipe: { ...sharedContentOf(recipe), name } })
}
