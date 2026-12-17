import type { Recipe } from '@proj-airi/core-agent'
import type { Tool } from '@xsai/shared-chat'
import type { JsonSchema } from 'xsschema'

import type { CardScript } from '../libs/bubble-cards/script'

import { errorMessageFrom } from '@moeru/std'
import { rawTool } from '@xsai/tool'

import { recipeScriptOf } from '../libs/bubble-cards/recipe-scripts'

/** The JSON Schema of a tool whose module gives none: an object without fields. */
const EMPTY_PARAMETERS: JsonSchema = { type: 'object', properties: {}, additionalProperties: false }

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

/**
 * Creates the tools that the modules of usable recipes export in `tools`. Each tool computes in QuickJS, for example the
 * rules of a game, and returns JSON for the model. It reaches nothing outside the runtime.
 *
 * A tool is named `<recipeToolPrefix>_<name>`, so two recipes can each have a tool of the same name. A module that does
 * not load gives no tools. `run(input, stored)` also reads the storage of its recipe, and only reads it.
 */
export async function createRecipeTools(recipes: readonly Recipe[], stored: (recipe: Recipe, script: CardScript) => Promise<unknown>): Promise<Tool[]> {
  const tools: Tool[] = []
  for (const recipe of recipes.filter(recipe => recipe.module)) {
    let script: CardScript
    try {
      script = await recipeScriptOf(recipe)
    }
    catch (error) {
      console.warn(`[recipes] The module of the recipe "${recipe.id}" did not load:`, errorMessageFrom(error))
      continue
    }
    for (const name of script.keys(['tools'])) {
      const description = script.read(['tools', name, 'description'])
      const parameters = script.read(['tools', name, 'parameters'])
      tools.push(rawTool({
        name: `${recipeToolPrefix(recipe.id)}_${name.replace(/\W/g, '_')}`.slice(0, 64),
        description: `${typeof description === 'string' ? description : name} (A tool of the recipe "${recipe.name}".)`,
        parameters: typeof parameters === 'object' && parameters !== null ? parameters as JsonSchema : EMPTY_PARAMETERS,
        // The module wrote the schema. Strict function calling needs every property in `required`, which a schema of a
        // module often leaves out, and a schema that the provider refuses fails every request of the chat.
        strict: false,
        execute: async (input) => {
          // The recipe can change its module between turns, so each call reads the module of now.
          const current = await recipeScriptOf(recipe)
          // A tool reads the storage of its recipe, so the character can answer from a history that the cards keep.
          const outcome = current.run(['tools', name, 'run'], input, await stored(recipe, current))
          return JSON.stringify('error' in outcome ? { error: outcome.error } : { result: outcome.value ?? null })
        },
      }))
    }
  }
  return tools
}
