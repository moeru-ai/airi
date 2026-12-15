import type { DecisionAction, Recipe, RecipeCard } from '@proj-airi/core-agent'
import type { Tool } from '@xsai/shared-chat'
import type { InferOutput } from 'valibot'

import type { ApprovalRequest, ApprovalRow, ApprovalText } from './approval'

import { MODEL_DECIDES_STEPS } from '@proj-airi/core-agent'
import { rawTool } from '@xsai/tool'
import { array, boolean, description, maxLength, minLength, nullable, picklist, pipe, regex, safeParse, strictObject, string, summarize } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { cardElementsPrompt } from '../libs/bubble-cards/card-node'
import { problemsOfRecipeCards, problemsOfRecipeTools } from '../libs/bubble-cards/recipe-card-check'
import { approvalProblems, approvalSettled, decideApproval, requestApproval } from './approval'

export const PROPOSE_RECIPE_TOOL_NAME = 'builtIn_proposeRecipe'

/** How to propose a recipe. The tool's description carries it, with the elements of card scripts at the end. */
const PROPOSE_RECIPE_DESCRIPTION = [
  'Save a recipe: a reusable skill of yours. It holds steps, and it can bring cards that show things in the chat and take presses.',
  'Propose a recipe when the owner asks for one, and also when the owner wants an ability that you do not have yet. The owner does not have to say "recipe". A single answer that needs no new ability needs no recipe.',
  'A rule for later, such as "when I say X, do Y", is a recipe with keywords. Propose it instead of saving it to memory, which holds facts about the owner.',
  'The call shows the recipe on an approval card, where the owner approves it, asks for changes, or says no. So propose instead of asking whether to make one. Ask first only when the goal is unclear.',
  'Use style "instructions" for steps you follow when they fit. Use style "decision" for a question that you judge after a keyword matches, before you reply. You always pick one of its answers, and each answer leads to an action.',
  `When the owner wants you to decide what each run does, use these instructions: "${MODEL_DECIDES_STEPS}"`,
  'Set background for a task that runs on its own and reports a result later, such as research. Leave it false for steps you follow in the conversation, such as a way of answering.',
  '',
  '## Cards',
  '',
  'A recipe needs cards when the owner adds, checks, moves, or picks things, or looks at a state that changes. Without a card, the owner reads the state as text and types each action. Give such a recipe its module and its cards in the same call.',
  'When the owner wants something to use in the chat, a recipe card is the way. Never give the owner code to save and run somewhere else.',
  'Only a card of a recipe takes presses, drags, and pinches in the chat and keeps a state. A reply card shows one snapshot, and an image tool and the artistry widgets only show a picture, so they cannot do this.',
  '',
  'Each card is a card script: `cards.<name>` in `module`, a JavaScript module that runs in QuickJS. The script draws the card itself, with elements of HTML and SVG. The module has this shape:',
  '',
  '```js',
  'export const cards = {',
  '  \'card-name\': {',
  '    view(data, state) {',
  '      return h(\'div\', { style: { display: \'grid\', gap: 8 } },',
  '        h(\'p\', { style: { color: \'var(--muted)\' } }, \'Some text\'),',
  '        h(\'button\', { onPress: \'next\', value: 1 }, \'Next\'))',
  '    },',
  '    on(event, data, state) {',
  '      return { update: { state: newState, text: \'The part as plain text\' } }',
  '    },',
  '  },',
  '}',
  '```',
  '',
  '- `view(data, state)` returns the elements of the card. `data` is the data of the part. `state` is what `on` kept, or null before the first event.',
  '- `on(event, data, state)` takes the events of the elements and returns an object with any of these effects at once, or nothing:',
  '  - `update: { state, text }` keeps a new state and the part as plain text. Without `text`, the part keeps its text. During a drag or a pinch, the card shows each new state at once and stores the last one at the end.',
  '  - `ask: { prompt, name }` asks you, the character, from inside the card, for example for your move in a game with the owner. Your answer comes back to the same card as the event `{ name, value }`, or `{ name: "answer", value }` without a name. Give each kind of question of a card its own name. The value is the parsed JSON when you answer in JSON, `{ refused: true, reason }` when the ask does not run, or `{ error }`. Ask for JSON when the card needs fields. Show in the state that you are thinking while the ask runs. An ask needs the capability "model" in `permissions`.',
  '  - `report: text` tells the conversation one line in the name of the card, and you answer it there. Every card that has an end or a result reports it.',
  '  - `end: true` ends the activity of the card, for example when a game is over. The card keeps its look and takes no more events. Until then the card takes events, also when newer cards of its kind come.',
  '  - `wake: { after, name, value }` sends the card the event `{ name, value }` after `after` milliseconds, from 1000 to 3600000 (one hour), for example for the end of a timer or an hourly check. For a longer timer, keep the time of its end in the state, and on each wake set the next wake until the end comes. The card keeps one wake, and a new one replaces it. The wake goes on while the card is off the screen and after a restart. To show time that passes, use `redraw` and no wake on each second.',
  '  - `fetch: { url, name, method, body, type }` loads from the network. The response comes back as the event `{ name, value }`, where value is `{ status, ok, body }`, `{ refused: true, reason }`, or `{ error }`. A fetch needs the capability "network".',
  '  - `open: { name, accept }` lets the owner pick a file. Its text comes back as the event `{ name, value: { name, type, text } }`. `save: { fileName, text, type, name }` gives the owner a file to save, and with `name` the event `{ name, value: { fileName } }` comes back after it. Both need the capability "files".',
  '  - `send: text` sends a message as if the owner wrote it. Use it only when the owner wants to say that text.',
  '  - A press of the owner allows one ask, one fetch, and one report in the events that follow it, its answers and its wakes. Without a press, a card makes each of them at most once a minute, for example a fetch on an hourly wake. A call over that comes back as `{ refused: true, reason: "limit" }`, and the event that brings a refusal makes no call. `send`, `open`, and `save` work only on a press. An event from `builtIn_cardEvent` keeps `update`, `end`, and `wake`, so you can start a timer that you showed.',
  '- The script keeps the state and runs any logic in JavaScript, for example the rules of a game or the math of a drawing. It reaches nothing outside its card except through these effects.',
  '- A game with the owner keeps one card: the owner plays on the card, and the card asks you for your move. To change a card that is already in the chat from your reply, call `builtIn_cardEvent` instead of showing a new part. `builtIn_showPart` returns the id of each part, and `builtIn_cardEvent` takes it when the chat shows more than one card of a kind, for example two reminders.',
  '',
  '## You take part',
  '',
  'You are the companion of the owner, so a card is something the owner does with you, also when the owner did not say so. Bring yourself into each card where you have a part:',
  '- When the activity has a partner, for example a game, a quiz, or a drill with a reply, take your turns with `ask` and show your short line in the card, in your own voice. The script keeps the rules, and you choose your move and your words.',
  '- Before you write the card, find where its activity ends or gives a result: a game or a round ends, a goal or a record is reached, a streak grows or breaks, a timer ends, or a puzzle is solved. The event that reaches that moment must return `report` with one line about it, so you answer the owner in the chat. Only a card without an end or a result, such as a reference or a converter, reports nothing.',
  '- A step that the script can compute alone, for example a sum, a count, or a lookup, needs no ask. Each ask costs a model call and a wait.',
  '',
  '- The module can also export `tools`: `tools.<name> = { description, parameters, run(input) }`, where parameters is a JSON Schema of an object with its `required` fields. While the recipe is on, you can call each tool to compute in JavaScript, for example the rules of a game.',
  '- `permissions` lists each capability that the code uses, with one sentence of purpose that the owner reads when the card asks: "model" for ask, "network" for fetch, and "files" for open and save.',
  '- A recipe is used again later, so make it and each card fit the kind of use, not only this request: a timer, not a noodle timer. The card reads what changes between uses from `data`, for example names, numbers, items, durations, or sizes, and the script keeps only the rules. You give the data each time you show the card with `builtIn_showPart`.',
  '- Before you write a card, list what can differ the next time: the players, the items, the amounts, the level, the duration. Each of them comes from `data`, and the example gives this use. Only a card that is the same in every use, for example a breathing circle, reads nothing from `data`.',
  '- Each card needs an example part, so the owner sees the card work before saving. The example shows one use. The approval card draws the examples, so draw no other card of them in your reply.',
  '',
  'The owner can also ask you for changes, and the result says what to change. Then propose the whole recipe again, its module and its cards included, with only those changes.',
  'The call shows the recipe on a card and waits for the owner\'s approval. The result tells you the decision. A recipe that the owner did not decide on waits in Settings, under Modules, Long-term memory, Recipes.',
  '',
  cardElementsPrompt(),
].join('\n')

/**
 * The part of the system prompt that says when to propose a recipe with cards. The description of a tool is read only
 * when the model already plans to call it, so without this part the model keeps a game or a score in text.
 * Only a run that offers the propose tool gets it.
 */
export function composeRecipeProposalPrompt() {
  return [
    '',
    '',
    `When the owner wants something to play or work with now whose state changes while it is used, such as a game, a score, a timer, or a shape to drag and try, and no recipe of yours fits, propose a recipe with cards through ${PROPOSE_RECIPE_TOOL_NAME}. Its card shows in the chat at once. Do not keep that state in text, and do not build a page or run a command for it.`,
  ].join('\n')
}

// Strict function calling needs every property in `required`. A value that does not apply is null.
const answerSchema = strictObject({
  meaning: pipe(string(), minLength(1), maxLength(200), description('What this answer means.')),
  action: pipe(picklist(['reply', 'stay-quiet', 'hint']), description('What happens on this answer: reply as usual, read without replying, or add a hint to the reply.')),
  hint: nullable(pipe(string(), maxLength(300), description('The hint text for the hint action. Null otherwise.'))),
})

const cardSchema = strictObject({
  name: pipe(string(), regex(/^[a-z][a-z0-9-]*$/), maxLength(40), description('The name of the card, in lowercase words with dashes.')),
  exampleData: pipe(string(), maxLength(8000), description('The data of an example part, as JSON text.')),
  exampleText: pipe(string(), minLength(1), maxLength(400), description('The example part as plain text.')),
})

const permissionSchema = strictObject({
  kind: pipe(picklist(['model', 'network', 'files']), description('model: a card asks you through the effect ask. network: a card fetches. files: a card opens or saves a file.')),
  purpose: pipe(string(), minLength(1), maxLength(200), description('What the recipe uses it for, in one sentence for the owner.')),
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
  module: nullable(pipe(string(), maxLength(60000), description('A JavaScript module for QuickJS that exports `cards` with the card scripts. Null when the recipe has no cards.'))),
  cards: nullable(pipe(array(cardSchema), description('The cards of the parts that the recipe shows in the chat. Null when it shows none.'))),
  permissions: nullable(pipe(array(permissionSchema), description('The capabilities that the code uses, each with its purpose. Null when it uses none.'))),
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

/** The cards of the input, with their examples read from JSON. Returns an error text for the model to fix. */
function cardsFromInput(input: InferOutput<typeof proposeRecipeParameters>): RecipeCard[] | string {
  const cards: RecipeCard[] = []
  for (const card of input.cards ?? []) {
    if (cards.some(other => other.name === card.name))
      return `Two cards are named "${card.name}". Give each card its own name.`
    let data: unknown
    try {
      data = JSON.parse(card.exampleData)
    }
    catch {
      return `The exampleData of the card "${card.name}" is not JSON.`
    }
    cards.push({ name: card.name, example: { data, text: card.exampleText.trim() } })
  }
  return cards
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
function recipeRequestOf(input: InferOutput<typeof proposeRecipeParameters>, preview?: NonNullable<ApprovalRow['cards']>): ApprovalRequest {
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
      reviseKey: 'stage.chat.reply-approval.recipe.revise',
    },
    units: [{
      rows: [
        { text: input.name.trim(), meta, details: input.description.trim() ? [input.description.trim()] : undefined },
        does,
        ...(preview?.cards.length ? [{ cards: preview }] : []),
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
        const cards = cardsFromInput(parsed.output)
        if (typeof cards === 'string')
          return approvalProblems([`Recipe not saved: ${cards}`])
        const module = parsed.output.module?.trim() || undefined
        const permissions = parsed.output.permissions?.map(permission => ({ kind: permission.kind, purpose: permission.purpose.trim() })) ?? []
        const cardProblems = await problemsOfRecipeCards(module, cards.map(card => ({ ...card, data: card.example.data })), permissions.map(permission => permission.kind))
        const toolProblems = await problemsOfRecipeTools(module)
        // The rules of the card language come with the problems of cards, so the model can fix a card without guessing.
        if (cardProblems.length > 0 || toolProblems.length > 0)
          return approvalProblems([...[...cardProblems, ...toolProblems].map(problem => `Recipe not saved: ${problem}`), ...(cardProblems.length ? [cardElementsPrompt()] : [])])
        const proposal = await options.propose({ ...recipe, ...(module ? { module } : {}), ...(cards.length ? { cards } : {}), ...(permissions.length ? { permissions } : {}) })
        const request = recipeRequestOf(parsed.output, cards.length ? { id: `proposal:${toolCallId}`, module, cards } : undefined)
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
