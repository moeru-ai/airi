import type { Recipe, RecipeContent, RecipeDecision, RecipePermission } from '@proj-airi/core-agent'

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

/**
 * The fields of a recipe that say what it does, with each key present, so a copy of them clears what the recipe lacks.
 * An approval compares this copy of what the owner saw with the stored record.
 */
export function recipeContentOf(recipe: RecipeContent): RecipeContent {
  const { name, description, instructions, decision, keywords, background, module, cards, permissions } = recipe
  return { name, description, instructions, decision, keywords, background, module, cards, permissions }
}

/**
 * The capabilities of a recipe without the grants of the owner. A new version that waits keeps only these, so a grant
 * stays on the recipe that the owner approved, and a grant that the owner takes back there holds for the version too.
 */
export function declaredPermissions(permissions: readonly RecipePermission[] | undefined): RecipePermission[] | undefined {
  return permissions?.map(({ kind, purpose }) => ({ kind, purpose }))
}

/**
 * Whether a card of `recipe` uses a capability without a question. A record answers with the grant that the owner gave
 * it. A new version that waits also takes the current grant of the approved recipe that it replaces, for the same
 * purpose. A recipe that does not declare the capability answers `missing`.
 */
export function capabilityOf(recipe: Recipe, kind: RecipePermission['kind'], recipes: readonly Recipe[]): 'missing' | 'allowed' | 'ask' {
  const declared = recipe.permissions?.find(entry => entry.kind === kind)
  if (!declared)
    return 'missing'
  const replaced = !recipe.approved && recipe.replaces ? recipes.find(entry => entry.id === recipe.replaces && entry.approved) : undefined
  const granted = [recipe, replaced].some(holder => holder?.permissions?.some(entry => entry.kind === kind && entry.purpose === declared.purpose && entry.allowed))
  return granted ? 'allowed' : 'ask'
}

/**
 * The ids of the recipes that the answers of a decision lead to. Only the owner adds such a target, in Settings, so a
 * change of the model keeps to the targets that the recipe and its waiting change hold.
 */
export function decisionTargetsOf(decision: RecipeDecision | undefined): Set<string> {
  return new Set(Object.values(decision?.actions ?? {}).flatMap(action => action?.kind === 'recipe' ? [action.recipeId] : []))
}

/**
 * How the owner tells a recipe apart where a decision leads to it: on the approval card and in the target menu of the
 * edit page. A name that another recipe of `recipes` has gets the purpose after it, and the id when the purpose is the
 * same too, because the approval writes the target by its id.
 *
 * @example
 * recipeLabelOf({ id: 'a', name: 'Check', description: 'Checks the weather.' }, [{ id: 'a', name: 'Check', description: 'Checks the weather.' }, { id: 'b', name: 'Check', description: 'Counts to five.' }])
 * // => 'Check · Checks the weather.'
 */
export function recipeLabelOf(recipe: Pick<Recipe, 'id' | 'name' | 'description'>, recipes: readonly Pick<Recipe, 'id' | 'name' | 'description'>[]): string {
  const name = recipe.name.trim()
  const named = recipes.filter(other => other.id !== recipe.id && other.name.trim() === name)
  if (!named.length)
    return name
  const purpose = recipe.description.trim()
  const label = purpose ? `${name} · ${purpose}` : name
  return named.some(other => other.description.trim() === purpose) ? `${label} · ${recipe.id}` : label
}
