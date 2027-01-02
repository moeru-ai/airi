import type { Recipe } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { RecipeScriptOf } from '../libs/bubble-cards/recipe-scripts'
import type { CardScript } from '../libs/bubble-cards/script'

import { errorMessageFrom } from '@moeru/std'
import { tool } from '@xsai/text'

/** The JSON Schema of a tool whose module gives none: an object without fields. */
const EMPTY_PARAMETERS: JSONSchema7 = { type: 'object', properties: {}, additionalProperties: false }

/**
 * The part of a tool name that names its recipe. It comes from the id of the recipe, so a tool keeps its name when other
 * recipes come, go, or turn off, and a call in the history names the same recipe later.
 *
 * @example
 * recipeToolPrefix('user:V1StGXR8_Z5jdHi6B-myT')
 * // => 'recipe_V1StGXR8'
 */
export function recipeToolPrefix(recipeId: string) {
  return `recipe_${recipeId.slice(recipeId.indexOf(':') + 1).slice(0, 8)}`
}

/** The longest tool name that the providers take. */
export const TOOL_NAME_MAX = 64

/**
 * The name of a tool of a recipe: the prefix of the recipe and the name in `tools`, with each character that a provider
 * refuses as `_`, cut to the length that providers take. Two names in `tools` can give one tool name, and the check of a
 * recipe reports them.
 *
 * @example
 * recipeToolName('recipe_V1StGXR8', 'read-a')
 * // => 'recipe_V1StGXR8_read_a'
 */
export function recipeToolName(prefix: string, name: string) {
  return `${prefix}_${name.replace(/\W/g, '_')}`.slice(0, TOOL_NAME_MAX)
}

/**
 * A tool name that no tool before it took. The first tool keeps its name, and a later tool with the same name gets
 * `_2`, `_3`, and on, in the order of the recipes and of their tools, so the chat keeps every tool.
 */
function freeToolName(name: string, taken: Set<string>) {
  let free = name
  for (let count = 2; taken.has(free); count++)
    free = `${name.slice(0, TOOL_NAME_MAX - `_${count}`.length)}_${count}`
  taken.add(free)
  return free
}

/**
 * The map of each list of recipes, by the list. The host gives the registration of a turn and the manuals of that turn
 * the same list of usable recipes, so both read one map. A change of any recipe gives a new list and a new map.
 */
const namesOfList = new WeakMap<readonly Recipe[], Promise<Map<string, Map<string, string>>>>()

/**
 * The tool names of the modules of some recipes, by recipe id and then by the name in `tools`. A tool is named with
 * `recipeToolName`, and a tool whose name an earlier one took gets `_2`, `_3`, and on, in the order of the recipes and of
 * their tools. The registration of a run and the manual of a recipe read this one map, so the manual names the tool that
 * runs. A module that does not load gives no names.
 */
export function recipeToolNamesOf(recipes: readonly Recipe[], scriptOf: RecipeScriptOf): Promise<Map<string, Map<string, string>>> {
  let names = namesOfList.get(recipes)
  if (!names) {
    const naming = nameTools(recipes, scriptOf)
    const named = naming.then(result => result.names)
    names = named
    namesOfList.set(recipes, named)
    // A module that did not load, for example past the time budget of its load, loads again on the next read, so its
    // tools come back with the next turn.
    void naming.then((result) => {
      if (!result.complete && namesOfList.get(recipes) === named)
        namesOfList.delete(recipes)
    })
  }
  return names
}

async function nameTools(recipes: readonly Recipe[], scriptOf: RecipeScriptOf): Promise<{ names: Map<string, Map<string, string>>, complete: boolean }> {
  const names = new Map<string, Map<string, string>>()
  let complete = true
  const taken = new Set<string>()
  for (const recipe of recipes.filter(recipe => recipe.module)) {
    let script: CardScript
    try {
      script = await scriptOf(recipe)
    }
    catch (error) {
      console.warn(`[recipes] The module of the recipe "${recipe.id}" did not load:`, errorMessageFrom(error))
      complete = false
      continue
    }
    names.set(recipe.id, new Map(script.keys(['tools']).map(name => [name, freeToolName(recipeToolName(recipeToolPrefix(recipe.id), name), taken)])))
  }
  return { names, complete }
}

/**
 * Creates the tools that the modules of usable recipes export in `tools`. Each tool computes in QuickJS, for example the
 * rules of a game, and returns JSON for the model. It reaches nothing outside the runtime.
 *
 * Each tool takes its name from `recipeToolNamesOf`, so two recipes can each have a tool of the same name. A module that
 * does not load gives no tools. `run(input, stored)` also reads the storage of its recipe, and only reads it. The tools
 * keep the module of the turn. A call runs only while `current` gives the recipe with that module.
 */
export async function createRecipeTools(recipes: readonly Recipe[], scriptOf: RecipeScriptOf, current: (id: string) => Recipe | undefined, stored: (recipe: Recipe, script: CardScript) => Promise<unknown>): Promise<ExecutableTool[]> {
  const tools: ExecutableTool[] = []
  const names = await recipeToolNamesOf(recipes, scriptOf)
  for (const recipe of recipes) {
    const toolNames = names.get(recipe.id)
    if (!toolNames)
      continue
    // The names loaded this module, so the cache gives the same script. A recipe that stopped since then gives no tools.
    const script = await scriptOf(recipe).catch(() => undefined)
    if (!script)
      continue
    for (const [name, toolName] of toolNames) {
      const description = script.read(['tools', name, 'description'])
      const parameters = script.read(['tools', name, 'parameters'])
      tools.push(tool({
        name: toolName,
        description: `${typeof description === 'string' ? description : name} (A tool of the recipe "${recipe.name}".)`,
        inputSchema: typeof parameters === 'object' && parameters !== null ? parameters as JSONSchema7 : EMPTY_PARAMETERS,
        // The module wrote the schema. Strict function calling needs every property in `required`, which a schema of a
        // module often leaves out, and a schema that the provider refuses fails every request of the chat.
        strict: false,
        execute: async (input) => {
          // The model read the schema of this module. A recipe that changed its module or left since runs nothing, so
          // an old call never loads the old module in place of the new one.
          const now = current(recipe.id)
          if (!now || (now.module ?? '') !== (recipe.module ?? ''))
            return JSON.stringify({ error: `The recipe "${recipe.name}" changed its code or turned off after this reply began, so the tool did not run. The tools of its new code come with the next message.` })
          const script = await scriptOf(now)
          // A tool reads the storage of its recipe, so the character can answer from a history that the cards keep.
          const outcome = script.run(['tools', name, 'run'], input, await stored(now, script))
          return JSON.stringify('error' in outcome ? { error: outcome.error } : { result: outcome.value ?? null })
        },
      }))
    }
  }
  return tools
}
