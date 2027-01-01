import type { ChatSlicesPart, Recipe, ToolContent } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { CardAction } from '../libs/bubble-cards/script'

import { errorMessageFrom } from '@moeru/std'
import { commandWordsOf } from '@proj-airi/core-agent'
import { tool } from '@xsai/text'
import { nanoid } from 'nanoid'
import { array, description, literal, minLength, object, parseJson, pipe, safeParse, strictObject, string, union } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { recipeCardKind } from '../libs/bubble-cards'
import { problemsOfRecipeCards } from '../libs/bubble-cards/recipe-card-check'

export const SHOW_PART_TOOL_NAME = 'builtIn_showPart'

/**
 * What the tool returns. The model reads it as JSON.
 * - `problems`: the part does not draw with its card. The model fixes the data and calls again.
 * - `shown`: the part shows in the reply. `part` is its id, which `builtIn_cardEvent` takes to name this part.
 *   `advice` lists what the recipe needs to change to work in full, for example a timer that repeats without the
 *   capability `timers`. The card shows anyway.
 */
export type ShowPartResult
  = | { status: 'problems', problems: string[] }
    | { status: 'shown', part: string, actions?: CardAction[], advice?: string[] }

const showPartParameters = strictObject({
  kind: pipe(string(), minLength(1), description('The kind of the part, one of the kinds that the description lists.')),
  data: pipe(string(), description('The data of the part, as JSON text, in the shape that the card reads.')),
  text: pipe(string(), minLength(1), description('The part as plain text, in a sentence or two. Copy, cloud sync, and the model read it in place of the card. Keep secrets out of it.')),
})

const showPartResultSchema = union([
  object({ status: literal('problems'), problems: array(string()) }),
  object({ status: literal('shown'), part: string() }),
])

// A finished call holds its arguments and its result as JSON text. The arguments also hold the summary that every call
// carries (see `stores/ai/chat-llm/tool-call-summary`), so the record reads only the fields of the part.
const recordedInputSchema = pipe(string(), parseJson(), object(showPartParameters.entries))
const recordedResultSchema = pipe(string(), parseJson(), showPartResultSchema)

/** The part of a finished call. A call whose part had problems adds none. */
function partOf(args: string, result: unknown): ChatSlicesPart[] {
  const input = safeParse(recordedInputSchema, args)
  const outcome = safeParse(recordedResultSchema, result)
  if (!input.success || !outcome.success || outcome.output.status !== 'shown')
    return []
  let data: unknown
  try {
    data = JSON.parse(input.output.data)
  }
  catch {
    return []
  }
  return [{ type: 'part', id: outcome.output.part, kind: input.output.kind, data, text: input.output.text.trim() }]
}

/** Calls of the part tool add their part to the reply in place of the call. */
export const showPartContent: ToolContent = { kind: 'part', contentOf: partOf }

/**
 * Creates the tool that shows a part in the reply, drawn by a card of a usable recipe. The steps of a recipe tell the
 * model when to show its parts, and the example of each card shows the model the shape of its data. `onShown` gets each
 * part that the reply shows, so the model can send it events before the reply is stored. `read` reads the new part as
 * it draws, with the storage of its recipe (see `readCardNow`): what keeps it from drawing, and the actions that the
 * model can send before its first event. `runs` tells whether a recipe still runs with its code.
 */
export async function createShowPartTool(recipes: readonly Recipe[], onShown: (partId: string, kind: string) => Promise<void>, read: (recipe: Recipe, card: string, data: unknown) => Promise<{ problems: string[], advice: string[], actions: CardAction[] }>, runs: (recipe: Recipe) => boolean): Promise<ExecutableTool[]> {
  const cards = recipes.flatMap(recipe => (recipe.cards ?? []).map(card => ({ recipe, card, kind: recipeCardKind(recipe.id, card.name) })))
  if (cards.length === 0)
    return []
  return [
    tool({
      name: SHOW_PART_TOOL_NAME,
      description: [
        'Shows a part in your reply, drawn by a card of a recipe. Use it when the steps of a recipe say to show something. The card draws the data, so the owner sees it instead of text.',
        'The result lists the actions of a card that has them. When the owner asks you to do something on the card, send one with builtIn_cardEvent.',
        'The result can carry `advice`: what the recipe needs to change to work in full. Tell the owner, and change the recipe when the owner wants it.',
        'The cards, with an example of their data:',
        ...cards.map(({ recipe, card, kind }) => `- ${kind} (recipe "${recipe.name}", card "${card.name}"): ${JSON.stringify(card.example.data)}`),
      ].join('\n'),
      inputSchema: await toJsonSchema(showPartParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(showPartParameters, rawInput)
        if (!parsed.success)
          return JSON.stringify({ status: 'problems', problems: ['The input does not match the schema. Give kind, data as JSON text, and text.'] } satisfies ShowPartResult)
        const entry = cards.find(({ kind }) => kind === parsed.output.kind)
        if (!entry)
          return JSON.stringify({ status: 'problems', problems: [`No card draws the kind "${parsed.output.kind}". Use one of the kinds in the description.`] } satisfies ShowPartResult)
        let data: unknown
        try {
          data = JSON.parse(parsed.output.data)
        }
        catch {
          return JSON.stringify({ status: 'problems', problems: ['The data is not JSON text.'] } satisfies ShowPartResult)
        }
        const now = await read(entry.recipe, entry.card.name, data).catch(error => ({ problems: [`The card does not load: ${errorMessageFrom(error) ?? 'unknown error'}`], advice: [], actions: [] }))
        if (now.problems.length > 0)
          return JSON.stringify({ status: 'problems', problems: now.problems } satisfies ShowPartResult)
        // The code runs on the example of the card, as at the approval of the recipe. A finding there needs a change of
        // the code, so the card shows, and the model reads the finding as advice.
        const advice = [...now.advice]
        advice.push(...await problemsOfRecipeCards(entry.recipe.module, [{ name: entry.card.name, data: entry.card.example.data }], entry.recipe.permissions?.map(permission => permission.kind) ?? [], { advice, names: entry.recipe.cards?.map(card => card.name), words: commandWordsOf(entry.recipe.keywords), mayRun: () => runs(entry.recipe) }))
        const { actions } = now
        // The call names the part now, so the model can send its events to this part later.
        const part = nanoid()
        try {
          await onShown(part, entry.kind)
        }
        catch (error) {
          return JSON.stringify({ status: 'problems', problems: [`The card does not show now: ${errorMessageFrom(error) ?? 'unknown error'}. Try again later.`] } satisfies ShowPartResult)
        }
        return JSON.stringify({ status: 'shown', part, ...(actions.length ? { actions } : {}), ...(advice.length ? { advice } : {}) } satisfies ShowPartResult)
      },
    }),
  ]
}
