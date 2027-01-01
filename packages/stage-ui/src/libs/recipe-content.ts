import type { Recipe, RecipeContent, RecipeDecision, RecipePermission } from '@proj-airi/core-agent'

import { isEqual, pick } from 'es-toolkit'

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

/** What a recipe does, without the grants of the owner. A new version starts from it. */
export function declaredContentOf(recipe: RecipeContent): RecipeContent {
  const content = recipeContentOf(recipe)
  return { ...content, permissions: declaredPermissions(content.permissions) }
}

/**
 * What a recipe file holds: what the recipe does, without its empty fields. A field that the owner fills and empties
 * again leaves the same file, so the signature of the recipe holds again.
 */
export function sharedContentOf(recipe: RecipeContent): RecipeContent {
  const content = declaredContentOf(recipe)
  return {
    ...content,
    background: content.background || undefined,
    module: content.module || undefined,
    cards: content.cards?.length ? content.cards : undefined,
    permissions: content.permissions?.length ? content.permissions : undefined,
  }
}

/**
 * What a recipe does after an approval of `change`. Only the fields that the change changed since its `base` move, so a
 * field that the owner changed meanwhile stays. A field that the change emptied empties.
 */
export function approvedContentOf(current: RecipeContent, change: RecipeContent & Pick<Recipe, 'base'>): RecipeContent {
  const moved = change.base ? changedKeys(change.base, change) : RECIPE_CONTENT_KEYS
  return { ...recipeContentOf(current), ...pick(recipeContentOf(change), [...moved]) }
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

/** A name as two recipes cannot share it: without outer spaces and letter case, as a tool call finds a recipe by name. */
export function recipeNameKeyOf(name: string) {
  return name.trim().toLowerCase()
}

/**
 * The other recipe of `recipes` that has the name `name`, if one has it. No two recipes share a name, so the owner and
 * the model tell them apart by it. A change that waits on a recipe (`replaces`) carries the name of that recipe, so only
 * recipes count. `self` is the id of the recipe that takes the name.
 */
export function recipeWithName<T extends Pick<Recipe, 'id' | 'name' | 'replaces'>>(name: string, recipes: readonly T[], self?: string): T | undefined {
  const key = recipeNameKeyOf(name)
  return recipes.find(recipe => !recipe.replaces && recipe.id !== self && recipeNameKeyOf(recipe.name) === key)
}

/**
 * The names of the recipes of `recipes`, as `uniqueRecipeName` compares them. A change that waits on a recipe
 * (`replaces`) carries the name of that recipe, so only recipes count.
 */
export function recipeNamesOf(recipes: readonly Pick<Recipe, 'name' | 'replaces'>[]): Set<string> {
  return new Set(recipes.filter(recipe => !recipe.replaces).map(recipe => recipeNameKeyOf(recipe.name)))
}

/**
 * The name `name`, or the first of `name 2`, `name 3`, and so on that is not in `taken` (see `recipeNamesOf`). It names
 * a recipe that comes in with a name that another recipe has, for example from a recipe file.
 *
 * @example
 * uniqueRecipeName('Water', recipeNamesOf([{ name: 'Water' }, { name: 'water 2' }]))
 * // => 'Water 3'
 */
export function uniqueRecipeName(name: string, taken: ReadonlySet<string>): string {
  const base = name.trim()
  let candidate = base
  for (let count = 2; taken.has(recipeNameKeyOf(candidate)); count++)
    candidate = `${base} ${count}`
  return candidate
}

/** The change `change` as its page and its card show it, with what `current` is outside this device. */
export function shownRecipeOf(current: Recipe | undefined, change: Recipe): Recipe {
  const { replaces: _replaces, base: _base, ...own } = change
  return current ? recipeWith(current, recipeContentOf(change)) : own
}

/**
 * The recipe that an approval of `change` saves over `current`, without the grants and the session lanes of the owner. A
 * change whose recipe is gone becomes a recipe of its own.
 */
export function approvedRecipeOf(current: Recipe | undefined, change: Recipe): Recipe {
  return current ? recipeWith(current, approvedContentOf(current, change)) : shownRecipeOf(current, change)
}

/**
 * The versions that a block of a change can name. The change starts from the code of `current` and uses its grants. Its page
 * and its card run the code of the version that they show. An approval saves another version after the owner edited
 * `current` meanwhile.
 */
export function versionsOfChange(current: Recipe | undefined, change: Recipe): Recipe[] {
  return current ? [current, shownRecipeOf(current, change), approvedRecipeOf(current, change)] : [approvedRecipeOf(current, change)]
}

export function publishedNameOf({ name, publishedName }: Pick<Recipe, 'name' | 'publishedName'>): string {
  return publishedName ?? name
}

/**
 * A recipe with other fields, for example after an edit, an approval, or a restore. A name that someone writes is the
 * name of the recipe everywhere, so the one before it goes.
 */
export function recipeWith(recipe: Recipe, fields: Partial<Recipe>): Recipe {
  const next = { ...recipe, ...fields }
  if (next.name !== recipe.name)
    delete next.publishedName
  return next
}

/** A recipe under a name that this device gives it, because another recipe has its name. */
export function renamedRecipe(recipe: Recipe, name: string): Recipe {
  return name === recipe.name ? recipe : { ...recipe, name, publishedName: publishedNameOf(recipe) }
}

/**
 * The new name of each recipe of `recipes` whose name an earlier recipe of the list has, by recipe id. The first recipe
 * of a name keeps it. Every name of the list stays taken, so a recipe named `Water 2` keeps its name, and a later
 * `Water` takes `Water 3`.
 *
 * @example
 * sharedRecipeNamesOf([{ id: 'a', name: 'Water' }, { id: 'b', name: 'water' }, { id: 'c', name: 'Water 2' }])
 * // => Map { 'b' => 'water 3' }
 */
export function sharedRecipeNamesOf(recipes: readonly Pick<Recipe, 'id' | 'name' | 'replaces'>[]): Map<string, string> {
  const taken = recipeNamesOf(recipes)
  const kept = new Set<string>()
  const renames = new Map<string, string>()
  for (const recipe of recipes) {
    const key = recipeNameKeyOf(recipe.name)
    if (!kept.has(key)) {
      kept.add(key)
      continue
    }
    const name = uniqueRecipeName(recipe.name, taken)
    taken.add(recipeNameKeyOf(name))
    renames.set(recipe.id, name)
  }
  return renames
}
