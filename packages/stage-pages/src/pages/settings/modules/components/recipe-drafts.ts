import type { RecipeHostLane } from '@proj-airi/core-agent'
import type { DecisionAction, RecipeFields, RecipePermission } from '@proj-airi/stage-ui/stores/recipes'

/** The fields of the edit page as the owner edits them. Text that must parse, for example example data, stays text. */
export interface RecipeForm {
  name: string
  description: string
  instructions: string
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
 * An unsaved form and the form of the stored recipe when the edits began. Save writes only the fields that differ from
 * `start`, so a field that changed in storage meanwhile keeps that change. `source` is the stored version that `start`
 * came from, which an approval holds for.
 */
interface RecipeDraft {
  form: RecipeForm
  start: RecipeForm
  source: RecipeFields | undefined
}

/**
 * The unsaved forms of the recipe edit pages, by recipe. Leaving the page keeps the form, so the next visit shows the
 * same edits. Save and Discard drop it. The forms live in this window only, and a reload drops them.
 */
export const recipeDrafts = new Map<string, RecipeDraft>()
