import type { RecipeHostLane } from '@proj-airi/core-agent'
import type { RecipeContentKey } from '@proj-airi/stage-ui/libs/recipe-content'
import type { DecisionAction, Recipe, RecipePermission } from '@proj-airi/stage-ui/stores/recipes'

/** The fields of the edit page as the owner edits them. Text that must parse, for example example data, stays text. */
export interface RecipeForm {
  name: string
  description: string
  /** The manual. A recipe whose runs the model decides keeps none here, and the store writes the host steps for it. */
  instructions: string
  /** Whether the model decides what each run does from the purpose of the recipe, without a manual. */
  decides: boolean
  /** One keyword per row. A form without keywords starts with one empty row. */
  keywords: string[]
  background: boolean
  module: string
  /** One card: the name of its script in the module, and an example. The example data is JSON text while it is edited. */
  cards: { name: string, exampleData: string, exampleText: string }[]
  question: string
  questionType: 'noul' | 'choice'
  answers: AnswerRow[]
  /**
   * The switches of the capabilities. `stored` is the switch as the stored recipe had it when the form last read it, so
   * a switch that differs from it is a change of the owner, and Save keeps only such changes.
   */
  permissions: { kind: RecipePermission['kind'], purpose: string, allowed: boolean, stored: boolean }[]
  /** Whether the turns that the cards of the recipe start keep the mode of the session, by lane of the desktop Host. */
  keepsSessionMode: Record<RecipeHostLane, boolean>
}

/** One answer row of a decision and the action it leads to. `reply` replies as usual, so it stores no action. */
export interface AnswerRow {
  meaning: string
  action: DecisionAction['kind'] | 'reply'
  hint: string
  recipeId: string
}

/**
 * An unsaved form and the stored version that it stands on. Save writes only the fields that differ from `base`, so a
 * field that changed in storage meanwhile keeps that change. `conflicts` names the fields that the owner changed and
 * that also changed in storage since.
 */
interface RecipeDraft {
  form: RecipeForm
  base: Recipe | undefined
  conflicts: RecipeContentKey[]
}

/**
 * The unsaved forms of the recipe edit pages, by recipe. Leaving the page keeps the form, so the next visit shows the
 * same edits. Save and Discard drop it. The forms live in this window only, and a reload drops them.
 */
export const recipeDrafts = new Map<string, RecipeDraft>()
