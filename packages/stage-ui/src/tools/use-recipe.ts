import type { Recipe } from '@proj-airi/core-agent'
import type { Tool } from '@xsai/shared-chat'

import { usableRecipes } from '@proj-airi/core-agent'
import { rawTool } from '@xsai/tool'
import { array, description, literal, maxLength, minLength, object, optional, picklist, pipe, safeParse, strictObject, string, union } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { JUDGE_RECIPE_TOOL_NAME, judgmentSkillText, parseJson } from './judge-recipe'

export const USE_RECIPE_TOOL_NAME = 'builtIn_useRecipe'

/**
 * What the tool returns. The chat renders it, and the model reads it as JSON.
 * - `loaded`: the recipe gave its manual to this conversation, which follows it now. `cards` is what the host read from
 *   the code of its cards (see `recipeReferenceOf`). A decision gives its question and answers instead.
 * - `started`: a background recipe accepted the task and runs it in its own session.
 * - Other states: the recipe did not start, with the usable names so the model can correct itself.
 */
export type UseRecipeResult
  = | { status: 'loaded', name: string, instructions: string, cards?: string }
    | { status: 'started', name: string, task: string }
    | { status: 'pending' | 'disabled' | 'unknown' | 'refused', name: string, usable: string[], reason?: string }

/** How the host starts a background recipe. Only the host makes the run exist. */
export type StartRecipe = (recipe: Recipe, task: string) => Promise<{ status: 'started' } | { status: 'refused', reason: string }>

const useRecipeParameters = strictObject({
  name: pipe(string(), minLength(1), maxLength(80), description('The name of the recipe, as the recipe list shows it.')),
  task: pipe(string(), maxLength(1000), description('For a background recipe: what it should do now, in one or two sentences, with the facts it needs from this conversation. Empty otherwise.')),
})

const useRecipeResultSchema = union([
  object({ status: literal('loaded'), name: string(), instructions: string(), cards: optional(string()) }),
  object({ status: literal('started'), name: string(), task: string() }),
  object({ status: picklist(['pending', 'disabled', 'unknown', 'refused']), name: string(), usable: array(string()), reason: optional(string()) }),
])

// A recorded call also holds the summary that every call carries (see `stores/ai/chat-llm/tool-call-summary`), so it is
// read for the fields of the recipe only.
const recordedInputSchema = object(useRecipeParameters.entries)

/**
 * Reads a recorded call for the chat: the recipe name and task from the arguments, and the outcome from the result.
 * A call that is still running, or a result in another shape, has no outcome.
 */
export function readRecipeUse(args: string, result: unknown): { name: string, task: string, outcome?: UseRecipeResult } {
  const input = safeParse(recordedInputSchema, parseJson(args))
  const outcome = safeParse(useRecipeResultSchema, parseJson(result))
  return {
    name: outcome.success ? outcome.output.name : input.success ? input.output.name : '',
    task: input.success ? input.output.task : '',
    outcome: outcome.success ? outcome.output : undefined,
  }
}

/** Recipes that a conversation can start: a manual with steps, or a decision. */
function isStartable(recipe: Recipe) {
  return recipe.instructions.trim().length > 0 || Boolean(recipe.decision)
}

/**
 * Lists the recipes for the run: the usable ones by name and purpose, and proposals that wait.
 * Steps never appear here. A call loads them, so the list stays short and stable.
 * The list is the current state, so it overrides older tool results in history about approval.
 */
export function describeRecipesForRun(recipes: readonly Recipe[]) {
  const usable = usableRecipes(recipes)
  const startable = usable.filter(isStartable)
  const pending = recipes.filter(recipe => !recipe.approved)
  const lines = [
    `When one of your recipes fits, call ${USE_RECIPE_TOOL_NAME} with its name. The call returns its manual. Follow it in this reply and in later replies while it fits.`,
    'A message that asks to make or change a recipe, or only talks about one, is not a use of it.',
    'A background recipe runs a task in its own space instead. Give it a short task, reply briefly, and never do its task yourself. Its result reaches you when it finishes.',
    `A judgment recipe is one question that you answer before you reply. Its call returns the question and the answers, and you answer it with ${JUDGE_RECIPE_TOOL_NAME}.`,
    'Never say that you used a recipe without the call. This list is the current state. It overrides earlier messages about approval.',
  ]
  lines.push(startable.length
    ? `Recipes you can use, enabled and approved by the owner:\n${startable.map(recipe => `- ${recipe.name}${recipe.background ? ' (background)' : recipe.decision ? ' (judgment)' : ''}: ${recipe.description}`).join('\n')}`
    : 'You have no recipes to use now.')
  if (pending.length)
    lines.push(`Proposals that wait for the owner's approval, so you cannot start them yet: ${pending.map(recipe => recipe.name).join(', ')}.`)
  return lines.join('\n')
}

/** Finds a recipe by its name or id. Names ignore letter case and outer spaces. */
function findRecipe(recipes: readonly Recipe[], name: string) {
  const wanted = name.trim().toLowerCase()
  return recipes.find(recipe => recipe.id === name.trim() || recipe.name.trim().toLowerCase() === wanted)
}

/** Finds the recipe that a call names, or the reason it cannot start. */
export function resolveRecipeUse(recipes: readonly Recipe[], name: string): Recipe | Exclude<UseRecipeResult, { status: 'started' | 'loaded' }> {
  const recipe = findRecipe(recipes.filter(isStartable), name)
  const usable = usableRecipes(recipes).filter(isStartable).map(entry => entry.name)
  if (!recipe)
    return { status: 'unknown', name, usable }
  if (!recipe.approved)
    return { status: 'pending', name: recipe.name, usable }
  if (!recipe.enabled)
    return { status: 'disabled', name: recipe.name, usable }
  return recipe
}

/** Options for the recipe tool. */
interface CreateUseRecipeToolOptions {
  /** Reads all recipes at call time, so approval and switches apply at once. */
  recipes: () => readonly Recipe[]
  /** Starts a background recipe in its own session. */
  start: StartRecipe
  /**
   * The part of a recipe that the host reads from the code of its cards (see `recipeReferenceOf`). It comes after the
   * manual of a loaded recipe.
   */
  reference?: (recipe: Recipe) => Promise<string>
  /**
   * Whether the command of this turn started the recipe. It resolves after that start ends.
   * A second start runs the same task again, and each run sends its own notice.
   */
  startedByMessage?: (recipe: Recipe) => Promise<boolean> | boolean
}

/** Creates the tool that uses a recipe. The call shows in the chat. */
export async function createUseRecipeTool(options: CreateUseRecipeToolOptions): Promise<Tool[]> {
  const parameters = await toJsonSchema(useRecipeParameters)

  return [
    rawTool({
      name: USE_RECIPE_TOOL_NAME,
      // The recipe list is the tool's description, so only a run that holds the tool reads it.
      description: describeRecipesForRun(options.recipes()),
      parameters,
      execute: async (rawInput) => {
        const parsed = safeParse(useRecipeParameters, rawInput)
        if (!parsed.success)
          return JSON.stringify({ status: 'unknown', name: '', usable: [] } satisfies UseRecipeResult)
        const recipes = options.recipes()
        const resolved = resolveRecipeUse(recipes, parsed.output.name)
        if ('status' in resolved)
          return JSON.stringify(resolved)
        if (resolved.decision)
          return JSON.stringify({ status: 'loaded', name: resolved.name, instructions: judgmentSkillText(resolved) } satisfies UseRecipeResult)
        if (!resolved.background) {
          const cards = await options.reference?.(resolved)
          return JSON.stringify({ status: 'loaded', name: resolved.name, instructions: resolved.instructions.trim(), ...(cards ? { cards } : {}) } satisfies UseRecipeResult)
        }
        if (await options.startedByMessage?.(resolved))
          return JSON.stringify({ status: 'refused', name: resolved.name, usable: [], reason: 'It already runs for this message. Its result comes back as a notice.' } satisfies UseRecipeResult)
        const task = parsed.output.task.trim()
        const started = await options.start(resolved, task)
        const result: UseRecipeResult = started.status === 'refused'
          ? { status: 'refused', name: resolved.name, usable: [], reason: started.reason }
          : { status: 'started', name: resolved.name, task }
        return JSON.stringify(result)
      },
    }),
  ]
}
