import type { DecisionAction, Recipe, RecipeDecision } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { RecipeManual } from './recipe-reference'

import { calledRecipeOf, decisionOptions, judgeDecision } from '@proj-airi/core-agent'
import { tool } from '@xsai/text'
import { isEqual } from 'es-toolkit'
import { description, literal, maxLength, minLength, object, optional, picklist, pipe, safeParse, strictObject, string, summarize, union } from 'valibot'
import { toRaw } from 'vue'
import { toJsonSchema } from 'xsschema'

export const JUDGE_RECIPE_TOOL_NAME = 'builtIn_judge'

/** How the host starts a background recipe that a judged answer leads to. */
export type StartJudgedRecipe = (recipe: Recipe) => Promise<{ status: 'started' | 'running' } | { status: 'refused', reason: string }>

/**
 * What follows an answer, as the chat shows it. The character reads the same step as `next` text.
 * - `reply`: the character replies as usual.
 * - `stay-quiet`: the character does not reply.
 * - `hint`: the character replies and keeps a sentence in mind.
 * - `recipe`: the character follows the steps of another recipe, judges it when it is a decision, or hands it to the background.
 */
export type JudgeFollow
  = | { kind: 'reply' }
    | { kind: 'stay-quiet' }
    | { kind: 'hint', text: string }
    | { kind: 'recipe', name: string, mode: 'steps' | 'decision' | 'background' }

/**
 * What the tool returns. The chat renders it, and the character reads `next` as its next step.
 * - `judged`: the answer that the character chose, and the next step that code chose for it.
 * - `reread`: the question changed since the character read it, so `next` gives the question of now to answer again.
 * - `invalid`: what the call got wrong, so the character can fix it.
 */
export type JudgeResult
  = | { status: 'judged', name: string, answer: string, next: string, follow: JudgeFollow }
    | { status: 'reread', name: string, next: string }
    | { status: 'invalid', reason: string }

const judgeParameters = strictObject({
  recipe: pipe(string(), minLength(1), maxLength(80), description('The id of the recipe whose question you judge, as its question gives it.')),
  answer: pipe(string(), minLength(1), maxLength(20), description('The id of the answer that fits, as the question lists it. Always pick one.')),
})

const judgeFollowSchema = union([
  object({ kind: picklist(['reply', 'stay-quiet']) }),
  object({ kind: literal('hint'), text: string() }),
  object({ kind: literal('recipe'), name: string(), mode: picklist(['steps', 'decision', 'background']) }),
])

const judgeResultSchema = union([
  object({ status: literal('judged'), name: string(), answer: string(), next: string(), follow: judgeFollowSchema }),
  object({ status: literal('reread'), name: string(), next: string() }),
  object({ status: literal('invalid'), reason: string() }),
])

/**
 * The text of a decision recipe for the model: its question and its answers, and nothing about what each answer leads to.
 * The character judges without seeing the consequences, and the tool result feeds the next step.
 */
export function judgmentText(recipe: Recipe) {
  const question = recipe.decision?.question
  if (!question)
    return recipe.instructions.trim()
  return [
    `Before you reply, judge this from the whole conversation: ${question.instructions.trim()}`,
    'Answers:',
    ...decisionOptions(question).map(option => `- ${option.id}: ${option.meaning.trim()}`),
    `Call ${JUDGE_RECIPE_TOOL_NAME} with recipe "${recipe.id}" and the answer that fits. Pick one answer even when the conversation leaves doubt, because there is no unsure answer. Its result tells you what to do next. Do not mention the judgment.`,
  ].join('\n')
}

/**
 * A plain copy of the decision of a recipe: the question and the actions, as the recipe list or a stored message holds
 * them. Each field leaves its reactive proxy first, because `structuredClone` cannot copy a proxy, also one inside a
 * plain object.
 */
export function decisionCopy(decision: RecipeDecision): RecipeDecision {
  return { question: structuredClone(toRaw(decision.question)), actions: structuredClone(toRaw(decision.actions)) }
}

/**
 * Asks the question of a decision recipe: the text that the model reads, and the version that the host records for it.
 * Both come from one copy of `decision`, so a record always matches the text that the model read. The code word, the
 * recipe tool, the next question of an answer, and a question asked again all ask through it.
 */
export function askedQuestionOf(recipe: Recipe, decision: RecipeDecision): { text: string, decision: RecipeDecision } {
  const copy = decisionCopy(decision)
  return { text: judgmentText({ ...recipe, decision: copy }), decision: copy }
}

/** Reads a recorded tool argument or result. Text is parsed as JSON, and text that is not JSON has no value. */
export function parseJson(value: unknown): unknown {
  if (typeof value !== 'string')
    return value
  try {
    return JSON.parse(value)
  }
  catch {
    return undefined
  }
}

// A recorded call also holds the summary that every call carries (see `stores/ai/chat-llm/tool-call-summary`), so it is
// read for the fields of the judgment only. A call recorded before recipe ids names its recipe in `name`.
const recordedInputSchema = object({ recipe: optional(string()), name: optional(string()) })

/**
 * Reads a recorded call for the chat: the recipe that the arguments name, an id or a name, and the outcome from the
 * result. `name` is the name of the recipe when the call says it, as the recipe was named then. A running call has no
 * outcome.
 */
export function readJudgment(args: string, result: unknown): { recipe: string, name: string, outcome?: JudgeResult } {
  const input = safeParse(recordedInputSchema, parseJson(args))
  const outcome = safeParse(judgeResultSchema, parseJson(result))
  return {
    recipe: input.success ? input.output.recipe ?? input.output.name ?? '' : '',
    name: outcome.success && outcome.output.status !== 'invalid' ? outcome.output.name : input.success ? input.output.name ?? '' : '',
    outcome: outcome.success ? outcome.output : undefined,
  }
}

/** Options for the judgment tool. */
interface CreateJudgeRecipeToolOptions {
  /**
   * The decision recipes that this turn can judge, read when the tool lists them and when an answer comes. An answer
   * reaches only one of them, so it never reaches a recipe that the owner turned off.
   */
  current: () => readonly Recipe[]
  /**
   * The decision of a recipe as the model read it in this send: its question and the actions of its answers. The host
   * reads it from the code words of the messages that the send carries. A question that the recipe tool or an answer
   * shows counts from the next model request, which carries that result. An answer counts only for the decision that
   * the model read.
   */
  shown: (recipeId: string) => RecipeDecision | undefined
  /**
   * Records that the result of the call `callId` shows `decision` of the recipe `recipeId` (see `askedQuestionOf`). It
   * counts once a model request carries that result.
   */
  show: (recipeId: string, decision: RecipeDecision, callId: string) => void
  /**
   * The usable recipes that an answer can lead to, read when the answer comes, so a recipe that the owner turned off
   * during the reply never starts.
   */
  recipes: () => readonly Recipe[]
  start: StartJudgedRecipe
  /** Loads the manual of a recipe that an answer leads to (see `recipeManualOf`). */
  load: (recipe: Recipe) => Promise<RecipeManual>
}

/**
 * Creates the tool that answers the question of a decision recipe.
 * The character gives only the answer that it picks. Code returns the next step of that answer.
 */
export async function createJudgeRecipeTool(options: CreateJudgeRecipeToolOptions): Promise<ExecutableTool[]> {
  const parameters = await toJsonSchema(judgeParameters) as JSONSchema7

  const REPLY_AS_USUAL = { next: 'Reply as usual.', follow: { kind: 'reply' } } as const

  /** The next step of an answer of the call `callId`, for the character and for the chat. Only code chooses it. */
  async function nextStep(action: DecisionAction | undefined, callId: string): Promise<{ next: string, follow: JudgeFollow }> {
    switch (action?.kind) {
      case 'stay-quiet':
        return { next: 'Do not reply to this message. End this turn with no text.', follow: { kind: 'stay-quiet' } }
      case 'hint':
        return { next: `Reply, and keep this in mind: ${action.text.trim()}`, follow: { kind: 'hint', text: action.text.trim() } }
      case 'recipe': {
        const target = options.recipes().find(recipe => recipe.id === action.recipeId)
        if (!target)
          return REPLY_AS_USUAL
        if (target.decision) {
          const asked = askedQuestionOf(target, target.decision)
          options.show(target.id, asked.decision, callId)
          return { next: `Next, ${asked.text}`, follow: { kind: 'recipe', name: target.name, mode: 'decision' } }
        }
        if (target.background) {
          const started = await options.start(target)
          return started.status !== 'refused'
            ? { next: `"${target.name}" runs in the background, and its result reaches you later. Reply briefly, and do not do its task yourself.`, follow: { kind: 'recipe', name: target.name, mode: 'background' } }
            : REPLY_AS_USUAL
        }
        const manual = await options.load(target)
        // The recipe can stop while its manual loads.
        if (!options.recipes().some(recipe => recipe.id === target.id))
          return REPLY_AS_USUAL
        return { next: [`Follow the steps of "${target.name}":\n${manual.instructions}`, manual.reference].filter(Boolean).join('\n\n'), follow: { kind: 'recipe', name: target.name, mode: 'steps' } }
      }
      default:
        return REPLY_AS_USUAL
    }
  }

  return [
    tool({
      name: JUDGE_RECIPE_TOOL_NAME,
      description: [
        'Answer the question of a decision recipe that the owner started or that you loaded. Judge only from the conversation.',
        'Give the id of the answer that fits. Always pick one answer: there is no unsure answer.',
        `The result tells you what to do next. Decision recipes: ${options.current().map(recipe => `${recipe.name} (id ${recipe.id})`).join(', ')}.`,
      ].join('\n'),
      inputSchema: parameters,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const callId = executeOptions?.callId ?? ''
        const parsed = safeParse(judgeParameters, rawInput)
        if (!parsed.success)
          return JSON.stringify({ status: 'invalid', reason: `The input does not match the schema.\n${summarize(parsed.issues)}` } satisfies JudgeResult)
        const decisions = options.current()
        const recipe = calledRecipeOf(decisions, parsed.output.recipe)
        if (!recipe?.decision)
          return JSON.stringify({ status: 'invalid', reason: `No decision recipe of this turn has that id, so the answer leads nowhere. Decision recipes: ${decisions.map(entry => `${entry.name} (id ${entry.id})`).join(', ') || 'none'}.` } satisfies JudgeResult)
        // The answer belongs to the question that the model read. A question that it never read in this send, or one that
        // the owner changed since, goes back to it first, so an old answer never leads to a new action.
        const read = options.shown(recipe.id)
        if (!read || !isEqual(read, recipe.decision)) {
          const asked = askedQuestionOf(recipe, recipe.decision)
          options.show(recipe.id, asked.decision, callId)
          return JSON.stringify({ status: 'reread', name: recipe.name, next: `Read the question of "${recipe.name}" as it is now, and answer it again: ${asked.text}` } satisfies JudgeResult)
        }
        const judged = judgeDecision(recipe.decision, parsed.output.answer)
        if (typeof judged === 'string')
          return JSON.stringify({ status: 'invalid', reason: judged } satisfies JudgeResult)
        return JSON.stringify({ status: 'judged', name: recipe.name, answer: judged.option.meaning, ...await nextStep(judged.action, callId) } satisfies JudgeResult)
      },
    }),
  ]
}
