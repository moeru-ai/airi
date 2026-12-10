import type { DecisionAction, Recipe } from '@proj-airi/core-agent'
import type { Tool } from '@xsai/shared-chat'
import type { InferOutput } from 'valibot'

import type { ApprovalRequest, ApprovalRow, ApprovalText } from './approval'

import { MODEL_DECIDES_STEPS } from '@proj-airi/core-agent'
import { rawTool } from '@xsai/tool'
import { array, boolean, description, maxLength, minLength, nullable, picklist, pipe, safeParse, strictObject, string, summarize } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { approvalProblems, approvalSettled, decideApproval, requestApproval } from './approval'

export const PROPOSE_RECIPE_TOOL_NAME = 'builtIn_proposeRecipe'

/** How to propose a recipe. The tool's description carries it. */
const PROPOSE_RECIPE_DESCRIPTION = [
  'Save a recipe that the owner asked for. A recipe is a reusable skill of yours. Call this when the owner asks you to create or save one.',
  'Ask first when the goal, the keywords, or the steps are unclear. Call the tool once the recipe is settled, not to draft it.',
  'Use style "instructions" for steps you follow when they fit. Use style "decision" for a question that you judge after a keyword matches, before you reply. You always pick one of its answers, and each answer leads to an action.',
  `When the owner wants you to decide what each run does, use these instructions: "${MODEL_DECIDES_STEPS}"`,
  'Set background for a task that runs on its own and reports a result later, such as research. Leave it false for steps you follow in the conversation, such as a way of answering.',
  'The call shows the recipe on a card and waits for the owner\'s approval. The result tells you the decision. A recipe that the owner did not decide on waits in Settings, under Modules, Long-term memory, Recipes.',
].join('\n')

// Strict function calling needs every property in `required`. A value that does not apply is null.
const answerSchema = strictObject({
  meaning: pipe(string(), minLength(1), maxLength(200), description('What this answer means.')),
  action: pipe(picklist(['reply', 'stay-quiet', 'hint']), description('What happens on this answer: reply as usual, read without replying, or add a hint to the reply.')),
  hint: nullable(pipe(string(), maxLength(300), description('The hint text for the hint action. Null otherwise.'))),
})

const proposeRecipeParameters = strictObject({
  name: pipe(string(), minLength(1), maxLength(80), description('A short name for the recipe.')),
  description: pipe(string(), maxLength(400), description('When the recipe fits.')),
  style: pipe(picklist(['instructions', 'decision']), description('instructions: steps to follow. decision: one question answered after a keyword matches, before a reply.')),
  instructions: nullable(pipe(string(), maxLength(4000), description('For instructions: what to do, step by step. Null for decision.'))),
  keywords: nullable(pipe(array(pipe(string(), maxLength(60))), description('Words in a message that point to this recipe. A decision needs at least one. Null when none.'))),
  question: nullable(pipe(string(), maxLength(400), description('For decision: the question about the latest message. Null for instructions.'))),
  answerType: nullable(pipe(picklist(['noul', 'choice']), description('For decision: noul is yes or no with exactly two answers, yes first. choice picks one answer. Null for instructions.'))),
  answers: nullable(pipe(array(answerSchema), description('For decision: the possible answers and their actions. Null for instructions.'))),
  background: pipe(boolean(), description('For instructions: true for a task that runs in its own space and reports a result later. False for steps you follow in the conversation.')),
})

/** The action of an answer. An answer that replies as usual has none. */
function toAction(answer: { action: 'reply' | 'stay-quiet' | 'hint', hint: string | null }): DecisionAction | undefined {
  if (answer.action === 'hint')
    return { kind: 'hint', text: answer.hint?.trim() ?? '' }
  return answer.action === 'stay-quiet' ? { kind: 'stay-quiet' } : undefined
}

/**
 * Builds the recipe that the tool input describes.
 * Returns an error text when a style misses what it needs, so the model can fix its call.
 */
function recipeFromInput(input: InferOutput<typeof proposeRecipeParameters>): Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'> | string {
  const keywords = input.keywords?.map(word => word.trim()).filter(Boolean) ?? []
  if (input.style === 'decision')
    return decisionRecipeFromInput(input, keywords)
  const instructions = input.instructions?.trim() ?? ''
  if (!instructions)
    return 'An instructions recipe needs instructions.'
  return {
    name: input.name.trim(),
    description: input.description.trim(),
    instructions,
    keywords,
    ...(input.background ? { background: true } : {}),
  }
}

/** Builds a decision recipe. Its answer keys are true and false, or option names. */
function decisionRecipeFromInput(input: InferOutput<typeof proposeRecipeParameters>, keywords: string[]): Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'> | string {
  const answers = input.answers ?? []
  const type = input.answerType ?? 'noul'
  if (!keywords.length)
    return 'A decision runs only after a keyword matches, so it needs keywords.'
  if (!input.question?.trim() || answers.length < 2)
    return 'A decision recipe needs a question and at least two answers.'
  if (type === 'noul' && answers.length !== 2)
    return 'A yes-or-no decision needs exactly two answers, yes first.'
  if (answers.some(answer => answer.action === 'hint' && !answer.hint?.trim()))
    return 'A hint answer needs hint text.'

  const keys = answers.map((_answer, index) => type === 'noul' ? (index === 0 ? 'true' : 'false') : `option_${index + 1}`)
  const instructions = input.question.trim()
  const question = type === 'noul'
    ? { type, instructions, criteria: { true: answers[0]!.meaning, false: answers[1]!.meaning } }
    : { type, instructions, criteria: Object.fromEntries(answers.map((answer, index) => [keys[index]!, answer.meaning])) }
  return {
    name: input.name.trim(),
    description: input.description.trim(),
    instructions: '',
    decision: {
      question,
      actions: Object.fromEntries(answers.flatMap((answer, index) => {
        const action = toAction(answer)
        return action ? [[keys[index]!, action]] : []
      })),
    },
    keywords,
  }
}

/**
 * The card of a proposal: one unit, as the recipes page lists a recipe. The name comes first, then a light line with
 * the kind and the code words, then the description. What the recipe does follows on a
 * light fill: the steps, or the question with its answers. The rows hold the words of the call, so the owner reads
 * what the model asked for.
 */
function recipeRequestOf(input: InferOutput<typeof proposeRecipeParameters>): ApprovalRequest {
  const keywords = input.keywords?.map(word => word.trim()).filter(Boolean) ?? []
  const meta: ApprovalText[] = [
    { textKey: input.style === 'decision' ? 'settings.pages.modules.memory-long-term.recipes.styles.decision' : 'settings.pages.modules.memory-long-term.recipes.styles.instructions' },
    ...(keywords.length ? [{ textKey: 'settings.pages.modules.memory-long-term.recipes.keywords_summary', params: { words: { list: keywords } } }] : []),
    ...(input.background ? [{ textKey: 'stage.chat.reply-approval.recipe.background' }] : []),
  ]
  const does: ApprovalRow = input.style === 'decision'
    ? {
        inset: true,
        body: input.question?.trim() ?? '',
        details: (input.answers ?? []).map(answer => ({
          textKey: 'stage.chat.reply-approval.recipe.answer',
          params: {
            meaning: answer.meaning.trim(),
            does: answer.action === 'hint'
              ? { textKey: 'stage.chat.reply-approval.recipe.hint', params: { hint: answer.hint?.trim() ?? '' } }
              : { textKey: answer.action === 'reply' ? 'stage.chat.reply-approval.recipe.reply' : 'stage.chat.reply-approval.recipe.stay-quiet' },
          },
        })),
      }
    : { inset: true, body: input.instructions?.trim() ?? '' }
  return {
    kind: 'recipe',
    labels: {
      titleKey: 'stage.chat.reply-approval.recipe.title',
      approveKey: 'stage.chat.reply-approval.recipe.approve',
      rejectKey: 'stage.chat.reply-approval.recipe.reject',
    },
    units: [{
      rows: [
        { text: input.name.trim(), meta, details: input.description.trim() ? [input.description.trim()] : undefined },
        does,
      ],
    }],
  }
}

/** Options for the recipe proposal tool. */
interface CreateProposeRecipeToolOptions {
  /** Stores the proposal unapproved, so Settings lists it while the owner decides. */
  propose: (recipe: Omit<Recipe, 'id' | 'source' | 'approved' | 'enabled'>) => Promise<Recipe>
  /** Approves the proposal and turns it on, after the owner allowed it on the card. */
  approve: (id: string) => Promise<void>
  /** Removes the proposal, after the owner said no on the card. */
  discard: (id: string) => Promise<void>
  /**
   * Calls `settled` once the owner approves or removes the proposal in Settings, while the card waits. Returns a
   * function that stops watching.
   */
  watchProposal: (id: string, settled: (approved: boolean) => void) => () => void
}

/**
 * Creates the tool that lets a conversation run save a recipe the owner asked for.
 * The caller offers it only to owner-private runs. Each call shows the recipe on an approval card and waits for the owner.
 */
export async function createProposeRecipeTool(options: CreateProposeRecipeToolOptions): Promise<Tool[]> {
  const parameters = await toJsonSchema(proposeRecipeParameters)

  return [
    rawTool({
      name: PROPOSE_RECIPE_TOOL_NAME,
      description: PROPOSE_RECIPE_DESCRIPTION,
      parameters,
      execute: async (rawInput, { toolCallId, abortSignal }) => {
        const parsed = safeParse(proposeRecipeParameters, rawInput)
        // Some providers do not enforce the schema, so the model learns which field to fix.
        if (!parsed.success)
          return approvalProblems([`Recipe not saved: the input does not match the schema. Every field is required, with null when it does not apply.\n${summarize(parsed.issues)}`])
        const recipe = recipeFromInput(parsed.output)
        if (typeof recipe === 'string')
          return approvalProblems([`Recipe not saved: ${recipe}`])
        const proposal = await options.propose(recipe)
        const request = recipeRequestOf(parsed.output)
        // The proposal waits in Settings too, so the window does not lose it. A decision there ends the card with it.
        let decidedInSettings: boolean | undefined
        const stopWatching = options.watchProposal(proposal.id, (approved) => {
          decidedInSettings = approved
          decideApproval(toolCallId, { approved })
        })
        const decision = await requestApproval(toolCallId, request, abortSignal).finally(stopWatching)
        if (decidedInSettings === undefined && decision?.approved)
          await options.approve(proposal.id)
        else if (decidedInSettings === undefined && decision)
          await options.discard(proposal.id)
        return approvalSettled(toolCallId, decision, decidedInSettings ? `The owner approved the recipe "${proposal.name}" in Settings.` : `The recipe "${proposal.name}" is saved and on.`, `The run stopped before the owner decided. The recipe proposal "${proposal.name}" waits for the owner's approval in Settings, under Modules, Long-term memory, Recipes.`)
      },
    }),
  ]
}
