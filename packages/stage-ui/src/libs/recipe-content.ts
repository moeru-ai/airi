import type { RecipeContent } from '@proj-airi/core-agent'

import { isEqual } from 'es-toolkit'

/**
 * The keys of the fields that say what a recipe does. A change that the character proposes moves some of them, and the
 * store writes only those, so a field that the change leaves keeps what the owner wrote meanwhile.
 */
export const RECIPE_CONTENT_KEYS = ['name', 'description', 'instructions', 'decision', 'keywords', 'background', 'module', 'cards', 'permissions'] as const satisfies ReadonlyArray<keyof RecipeContent>

export type RecipeContentKey = typeof RECIPE_CONTENT_KEYS[number]

/** How each field compares: a field that one version lacks equals its empty value, and a grant is no change. */
const comparable: { [Key in RecipeContentKey]: (fields: Partial<RecipeContent>) => unknown } = {
  name: fields => fields.name,
  description: fields => fields.description,
  instructions: fields => fields.instructions ?? '',
  decision: fields => fields.decision,
  keywords: fields => fields.keywords ?? [],
  background: fields => Boolean(fields.background),
  module: fields => fields.module ?? '',
  cards: fields => fields.cards ?? [],
  permissions: fields => fields.permissions?.map(({ kind, purpose }) => ({ kind, purpose })) ?? [],
}

/**
 * The fields that differ between two versions of what a recipe does. The approval card lists them, and an approval
 * saves nothing when the recipe differs from what its card showed. The grant of a capability is the choice of the
 * owner, not a change of the recipe, so it never counts.
 *
 * @example
 * changedKeys(
 *   { name: 'Weather', permissions: [{ kind: 'network', purpose: 'Loads the forecast.' }] },
 *   { name: 'Weather', cards: [], permissions: [{ kind: 'network', purpose: 'Loads the forecast.', allowed: true }] },
 * )
 * // => []
 */
export function changedKeys(before: Partial<RecipeContent>, after: Partial<RecipeContent>): RecipeContentKey[] {
  return RECIPE_CONTENT_KEYS.filter(key => !isEqual(comparable[key](before), comparable[key](after)))
}
