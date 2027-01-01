import type { RecipeContent } from '@proj-airi/core-agent'

import { RECIPE_PERMISSION_KINDS, repeatedPermissionKinds } from '@proj-airi/core-agent'

import * as v from 'valibot'

import { recipeCardsSchema, recipeDecisionActionSchema, recipeDecisionQuestionSchema } from '../composables/data-maintenance-schemas'

const recipeMemberSchema = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1)),
  description: v.string(),
  instructions: v.string(),
  decision: v.optional(v.strictObject({
    question: recipeDecisionQuestionSchema,
    actions: v.record(v.string(), recipeDecisionActionSchema),
  })),
  keywords: v.array(v.string()),
  background: v.optional(v.boolean()),
  module: v.optional(v.string()),
  cards: v.optional(recipeCardsSchema),
  permissions: v.optional(v.pipe(
    v.array(v.strictObject({ kind: v.picklist(RECIPE_PERMISSION_KINDS), purpose: v.pipe(v.string(), v.trim(), v.minLength(1)) })),
    v.check(list => repeatedPermissionKinds(list).length === 0, 'A recipe declares a capability twice. Each capability has one purpose.'),
  )),
})

/**
 * Reads the `recipe` member of a recipe file, or gives `undefined` for a value that is none.
 *
 * A decision answer that leads to another recipe names that recipe by its id on the device that exported it. The
 * answers whose recipe this device does not have drop, so they reply as usual.
 */
export function readRecipeMember(member: unknown, knownRecipeIds: ReadonlySet<string>): RecipeContent | undefined {
  const parsed = v.safeParse(recipeMemberSchema, member)
  if (!parsed.success)
    return undefined
  const { decision, ...recipe } = parsed.output
  if (!decision)
    return recipe
  const actions = Object.fromEntries(Object.entries(decision.actions).filter(([, action]) => action.kind !== 'recipe' || knownRecipeIds.has(action.recipeId)))
  return { ...recipe, decision: { ...decision, actions } }
}
