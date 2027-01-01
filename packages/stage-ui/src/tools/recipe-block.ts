import type { Recipe } from '@proj-airi/core-agent'

import type { RecipeVersionMark } from '../libs/recipe-signature'
import type { RecipeCase } from '../libs/recipe-signing-cloud'

/** The block of AIRI Cloud that covers a recipe. A tool reads it at call time, because a block can come during a turn. */
export type RecipeBlockOf = (recipe: Recipe) => RecipeCase | undefined

/** The block that covers a version, also one that no record holds yet. */
export type VersionBlockOf = (version: RecipeVersionMark) => RecipeCase | undefined

/** Why a tool refuses a blocked recipe. The model reads it, and the details of the call show it. */
export function blockedRecipeReason({ reason, caseId }: RecipeCase) {
  return `AIRI Cloud blocked this recipe, so it cannot run or change. Reason: ${reason} Case: ${caseId}.`
}
