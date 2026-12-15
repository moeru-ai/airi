import type { RecipeContent } from '@proj-airi/core-agent'

/**
 * The keys of the fields that say what a recipe does. A change that the character proposes moves some of them, and the
 * store writes only those, so a field that the change leaves keeps what the owner wrote meanwhile.
 */
export const RECIPE_CONTENT_KEYS = ['name', 'description', 'instructions', 'decision', 'keywords', 'background', 'module', 'cards', 'permissions'] as const satisfies ReadonlyArray<keyof RecipeContent>
