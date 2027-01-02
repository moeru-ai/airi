import type { Recipe, RecipeDecision } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { RecipeBlockOf } from './recipe-block'
import type { RecipeManual } from './recipe-reference'

import { calledRecipeOf } from '@proj-airi/core-agent'
import { tool } from '@xsai/text'
import { array, description, literal, maxLength, minLength, object, optional, picklist, pipe, safeParse, strictObject, string, union } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { askedQuestionOf, JUDGE_RECIPE_TOOL_NAME, parseJson } from './judge-recipe'
import { blockedRecipeReason } from './recipe-block'

export const USE_RECIPE_TOOL_NAME = 'builtIn_useRecipe'

/**
 * What the tool returns. The chat renders it, and the model reads it as JSON.
 * - `loaded`: the recipe gave its manual to this conversation, which follows it now. `cards` is what the host read from
 *   the code of its cards (see `recipeManualOf`). A decision gives its question and answers instead.
 * - `started`: a background recipe accepted the task and runs it in its own session.
 * - Other states: the recipe did not start, with the usable names so the model can correct itself.
 */
export type UseRecipeResult
  = | { status: 'loaded', name: string, instructions: string, cards?: string }
    | { status: 'started', name: string, task: string }
    | { status: 'pending' | 'disabled' | 'unknown' | 'refused', name: string, usable: string[], reason?: string }

/** How the host starts a background recipe. Only the host makes the run exist. */
export type StartRecipe = (recipe: Recipe, task: string) => Promise<{ status: 'started' | 'running' } | { status: 'refused', reason: string }>

const useRecipeParameters = strictObject({
  recipe: pipe(string(), minLength(1), maxLength(80), description('The id of the recipe, as the recipe list gives it.')),
  task: pipe(string(), maxLength(1000), description('For a background recipe: what it should do now, in one or two sentences, with the facts it needs from this conversation. Empty otherwise.')),
})

const useRecipeResultSchema = union([
  object({ status: literal('loaded'), name: string(), instructions: string(), cards: optional(string()) }),
  object({ status: literal('started'), name: string(), task: string() }),
  object({ status: picklist(['pending', 'disabled', 'unknown', 'refused']), name: string(), usable: array(string()), reason: optional(string()) }),
])

// A recorded call also holds the summary that every call carries (see `stores/ai/chat-llm/tool-call-summary`), so it is
// read for the fields of the recipe only. A call recorded before recipe ids names its recipe in `name`.
const recordedInputSchema = object({ recipe: optional(string()), name: optional(string()), task: optional(string()) })

/**
 * Reads a recorded call for the chat: the recipe that the arguments name, the task, and the outcome from the result.
 * `recipe` is what the call gave, an id or a name. `name` is the name of the recipe when the call says it. A call that is
 * still running, or a result in another shape, has no outcome.
 */
export function readRecipeUse(args: string, result: unknown): { recipe: string, name: string, task: string, outcome?: UseRecipeResult } {
  const input = safeParse(recordedInputSchema, parseJson(args))
  const outcome = safeParse(useRecipeResultSchema, parseJson(result))
  return {
    recipe: input.success ? input.output.recipe ?? input.output.name ?? '' : '',
    name: outcome.success ? outcome.output.name : input.success ? input.output.name ?? '' : '',
    task: input.success ? input.output.task ?? '' : '',
    outcome: outcome.success ? outcome.output : undefined,
  }
}

/**
 * Lists the recipes for the run: the ones that it can start, by name, id, and purpose, and proposals that wait.
 * Steps never appear here. A call loads them, so the list stays short and stable.
 * The list is the current state, so it overrides older tool results in history about approval.
 */
export function describeRecipesForRun(startable: readonly Recipe[], recipes: readonly Recipe[]) {
  const pending = recipes.filter(recipe => !recipe.approved)
  const lines = [
    `When one of your recipes fits, call ${USE_RECIPE_TOOL_NAME} with its id. The call returns its manual. Follow it in this reply and in later replies while it fits.`,
    'A message that asks to make or change a recipe, or only talks about one, is not a use of it.',
    'A background recipe runs a task in its own space instead. Give it a short task, reply briefly, and never do its task yourself. Its result reaches you when it finishes.',
    ...startable.some(recipe => recipe.decision)
      ? [`A judgment recipe is one question that you answer before you reply. Its call returns the question and the answers, and you answer it with ${JUDGE_RECIPE_TOOL_NAME}.`]
      : [],
    'Never say that you used a recipe without the call. This list is the current state. It overrides earlier messages about approval.',
  ]
  lines.push(startable.length
    ? `Recipes you can use, enabled and approved by the owner:\n${startable.map(recipe => `- ${recipe.name} (id ${recipe.id})${recipe.background ? ' (background)' : recipe.decision ? ' (judgment)' : ''}: ${recipe.description}`).join('\n')}`
    : 'You have no recipes to use now.')
  if (pending.length)
    lines.push(`Proposals that wait for the owner's approval, so you cannot start them yet: ${pending.map(recipe => recipe.name).join(', ')}.`)
  return lines.join('\n')
}

/**
 * Finds the recipe that a call names among the ones that the turn can start, or the reason that it cannot start. A
 * proposal or a recipe that is off gives its own reason, so the model can tell the owner.
 */
export function resolveRecipeUse(startable: readonly Recipe[], recipes: readonly Recipe[], key: string, blockOf?: RecipeBlockOf): Recipe | Exclude<UseRecipeResult, { status: 'started' | 'loaded' }> {
  const usable = startable.map(entry => entry.name)
  // An id names its recipe among all recipes, so the id of a recipe that is off never reaches another one by its name.
  // A name counts only when no recipe has that id.
  const known = recipes.find(entry => entry.id === key.trim()) ?? calledRecipeOf(startable, key) ?? calledRecipeOf(recipes, key)
  const ready = known && startable.find(entry => entry.id === known.id)
  if (ready)
    return ready
  // A blocked recipe keeps its switch and its approval, so the block comes before them as the reason.
  const block = known && blockOf?.(known)
  if (block)
    return { status: 'refused', name: known.name, usable, reason: blockedRecipeReason(block) }
  if (known && !known.approved)
    return { status: 'pending', name: known.name, usable }
  if (known && !known.enabled)
    return { status: 'disabled', name: known.name, usable }
  return { status: 'unknown', name: known?.name ?? key, usable }
}

/** Options for the recipe tool. */
interface CreateUseRecipeToolOptions {
  /**
   * The recipes that this turn can start, read at call time. The host picks them for the turn, so the list, a call, and
   * the judgment tool of the turn agree. A call starts only one of them.
   */
  startable: () => readonly Recipe[]
  /** Reads all recipes at call time, so a proposal or a recipe that is off gets its reason. */
  recipes: () => readonly Recipe[]
  blockOf?: RecipeBlockOf
  /**
   * Starts a background recipe in its own session. It gives `running` when the code word or an answer of this message
   * started the recipe already, so the task never runs twice for one message.
   */
  start: StartRecipe
  /** Loads the manual of a recipe for this run (see `recipeManualOf`). */
  load: (recipe: Recipe) => Promise<RecipeManual>
  /**
   * Records that the result of the call `callId` shows `decision` of the recipe `recipeId` (see `askedQuestionOf`), so
   * the judgment tool takes an answer to it once a model request carries that result.
   */
  show: (recipeId: string, decision: RecipeDecision, callId: string) => void
}

/** Creates the tool that uses a recipe. The call shows in the chat. */
export async function createUseRecipeTool(options: CreateUseRecipeToolOptions): Promise<ExecutableTool[]> {
  const parameters = await toJsonSchema(useRecipeParameters) as JSONSchema7

  return [
    tool({
      name: USE_RECIPE_TOOL_NAME,
      // The recipe list is the tool's description, so only a run that holds the tool reads it.
      description: describeRecipesForRun(options.startable(), options.recipes().filter(recipe => !options.blockOf?.(recipe))),
      inputSchema: parameters,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const parsed = safeParse(useRecipeParameters, rawInput)
        if (!parsed.success)
          return JSON.stringify({ status: 'unknown', name: '', usable: options.startable().map(entry => entry.name) } satisfies UseRecipeResult)
        const resolved = resolveRecipeUse(options.startable(), options.recipes(), parsed.output.recipe, options.blockOf)
        if ('status' in resolved)
          return JSON.stringify(resolved)
        if (resolved.decision) {
          const asked = askedQuestionOf(resolved, resolved.decision)
          options.show(resolved.id, asked.decision, executeOptions?.callId ?? '')
          return JSON.stringify({ status: 'loaded', name: resolved.name, instructions: asked.text } satisfies UseRecipeResult)
        }
        if (!resolved.background) {
          const manual = await options.load(resolved)
          // The recipe can stop while its manual loads.
          const now = resolveRecipeUse(options.startable(), options.recipes(), resolved.id, options.blockOf)
          if ('status' in now)
            return JSON.stringify(now)
          return JSON.stringify({ status: 'loaded', name: resolved.name, instructions: manual.instructions, ...(manual.reference ? { cards: manual.reference } : {}) } satisfies UseRecipeResult)
        }
        const task = parsed.output.task.trim()
        const started = await options.start(resolved, task)
        let result: UseRecipeResult = { status: 'started', name: resolved.name, task }
        if (started.status === 'refused')
          result = { status: 'refused', name: resolved.name, usable: [], reason: started.reason }
        else if (started.status === 'running')
          result = { status: 'refused', name: resolved.name, usable: [], reason: 'It already runs for this message. Its result comes back as a notice.' }
        return JSON.stringify(result)
      },
    }),
  ]
}
