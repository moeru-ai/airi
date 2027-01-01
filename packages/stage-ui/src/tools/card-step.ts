import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { CardCodeRun, CardStepAnswer, CardStepRequest } from '../stores/chat/card-scripts'

import { tool } from '@xsai/text'
import { array, description, minLength, nullable, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { CARD_STEP_TOOL_NAME, REDO_CARD_STEP_TOOL_NAME } from '../libs/bubble-cards/card-step'
import { problemsOfStepCode } from '../libs/bubble-cards/recipe-card-check'
import { codeEditSchema, editCode } from './code-edits'

const cardStepParameters = strictObject({
  id: pipe(string(), minLength(1), description('The id of the step that waits, as its message gives it.')),
  code: nullable(pipe(string(), minLength(1), description('The whole code that does the step on this computer from now on. Null with edits, and when no code can do it.'))),
  edits: nullable(pipe(array(codeEditSchema), minLength(1), description('Changes of the code that you gave last or that the message of the step shows, in order. Null otherwise.'))),
  problem: nullable(pipe(string(), description('Why the step cannot be done. `local` throws it in the script. Null otherwise.'))),
})

const redoParameters = strictObject({
  recipe: pipe(string(), minLength(1), description('The id of the recipe.')),
  step: pipe(string(), minLength(1), description('The name of the step in `locals` of the recipe.')),
  problem: pipe(string(), minLength(1), description('What the step does wrong, as the owner noticed it or as you found out.')),
})

/** What the character reads about the run of its code. */
const RUN_NOTES: Record<CardCodeRun['state'], string> = {
  done: `The script goes on with this value. Read what the calls gave: when they show that the work did not happen, take the code back with ${REDO_CARD_STEP_TOOL_NAME}. The card asks the owner at the end whether the run worked, so do not ask it yourself.`,
  failed: 'The step still waits under the same id. Repair the code with `edits`, and call this tool again.',
  stopped: 'The script stopped, so nothing waits for this step any more. Do not answer it again.',
  running: 'The code still runs, and the owner wants to talk to you. End your reply. When the code fails later, the step comes to you again.',
}

/**
 * Creates the tool that answers a step of this computer, which a card script waits for. The code runs at once, because the
 * owner started the script, and its commands obey the approval of the chat. The result brings its error or its output
 * back, so the character repairs it in the same turn.
 *
 * A second tool takes back code that this computer keeps, because a run can go wrong without an error.
 */
export async function createCardStepTool(options: {
  /** The steps that wait for an answer. */
  waitingSteps: () => CardStepRequest[]
  /** Answers a step, and resolves when its code ended or when the chat needs the character. Undefined when nothing waits. */
  answer: (id: string, answer: CardStepAnswer, signal?: AbortSignal) => Promise<CardCodeRun | undefined>
  /** Whether the session has the tool that reads a recipe. The session of a background recipe has none. */
  readsRecipes: boolean
  /** Takes back the code that this computer keeps for a step. False when it keeps none. */
  rejectCode: (recipeId: string, step: string, problem: string) => Promise<boolean>
}): Promise<ExecutableTool[]> {
  const problemsResult = (problems: string[]) => JSON.stringify({ status: 'problems', problems })
  /** What the character reads when its answer finds no step. */
  const gone = (id: string) => {
    const waiting = options.waitingSteps()
    return problemsResult([waiting.length
      ? `No step waits under the id "${id}". These steps wait: ${waiting.map(step => `"${step.id}" for "${step.name}"`).join(', ')}.`
      : 'The script of the step stopped, so nothing waits for this answer. The step comes to you again at its next run.'])
  }
  return [
    tool({
      name: CARD_STEP_TOOL_NAME,
      description: [
        `Answers a step that a card script waits for on this computer. A message of the card names the step, its id, what it does, and its input. Use this tool only for such a message. The manual of the recipe has the rules that the step obeys.${options.readsRecipes ? ' When you do not see the manual, read the recipe with \`builtIn_readRecipe\` first.' : ''}`,
        'Give code, so the card does the step alone the next time. First find out with your tools what this computer has. Prefer a command of the system to a program that is not installed. Pick one that can do all that the description says.',
        'The code runs at once, and the result of this call says how it went: the error or the value, and what each call gave. Repair it until the step does its work.',
        'The code is a module for QuickJS: `export default async ({ input, call }) => { ... }`. `input` is the input of the step, and the value that the function returns is its result. `await call(tool, args)` calls a tool by its server and its name, as `server::tool`, with the arguments that the tool takes from you.',
        '`airi-terminal::terminal_exec` runs a shell command with the argument `command`. `airi-terminal::computer_observe`, `airi-terminal::computer_act`, and `airi-terminal::computer_verify` see and use the screen. The tools of each connected MCP server work the same way.',
        '`call` gives the output alone, without the parts that you see around it when you use the tool yourself. A command gives `{ exitCode, stdout, stderr }`. Another tool gives its structured content, or else its text.',
        'A command throws when its exit code is not 0. It starts in the folder of the recipe, and it has no time limit, so give no `timeoutMs`. The step ends when its command ends, and a stop of the card stops the command, so never put a command in the background.',
        'AIRI can ask the owner for each command. So do work that repeats or goes on in one command, which runs until its work ends or the card stops it. When the step keeps a state in a file, the same command writes it, from what the program that does the work really reports.',
        'When the work fails, let the code throw. A result that tells of a failure reaches the card as a success. A program can report a problem and still end with the exit code 0, so throw when its output says that the work did not happen.',
        'Read every path and every changing value from `input`, and quote it for the shell. A path can start with `~`, which the shell does not open inside quotes, so put `"$HOME"` in its place. The code runs again with other input.',
        'Give problem when the step cannot be done here at all.',
        'A command of yours can wait for the approval of the owner, and its result comes in your next turn. Then end your reply without an answer, because the step waits for you. When the owner declines such a check, write the code from what you know.',
      ].join('\n'),
      inputSchema: await toJsonSchema(cardStepParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const parsed = safeParse(cardStepParameters, rawInput)
        if (!parsed.success)
          return problemsResult(['The input does not match the schema. Give id, and one of code, edits, and problem. The others are null.'])
        const { id, code: whole, edits, problem } = parsed.output
        if ([whole, edits, problem].filter(value => value !== null).length !== 1)
          return problemsResult(['Give exactly one of code, edits, and problem. The others are null.'])
        const request = options.waitingSteps().find(step => step.id === id)
        if (!request)
          return gone(id)
        if (problem !== null)
          return await options.answer(id, { problem }) ? JSON.stringify({ status: 'answered' }) : gone(id)
        const edited = edits ? editCode(request.failed?.code ?? '', edits, 'edits') : { code: whole! }
        if ('problem' in edited)
          return problemsResult([edited.problem])
        const problems = await problemsOfStepCode(edited.code)
        if (problems.length)
          return problemsResult(problems)
        const ran = await options.answer(id, edited, executeOptions?.signal)
        if (!ran)
          return gone(id)
        const { state, ...how } = ran
        return JSON.stringify({ status: state, ...how, note: RUN_NOTES[state] })
      },
    }),
    tool({
      name: REDO_CARD_STEP_TOOL_NAME,
      description: [
        'Takes back the code that this computer keeps for a step of a recipe, and says what has to change. Use it when the step runs without an error and does not do its work, as the owner noticed it or as you found out, and when the owner wants the step done in another way on this computer.',
        'The step then comes to you as a message at its next run, with the old code and the problem. So run the script again after this call, with `builtIn_cardEvent` or with a press of the owner.',
      ].join('\n'),
      inputSchema: await toJsonSchema(redoParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(redoParameters, rawInput)
        if (!parsed.success)
          return problemsResult(['The input does not match the schema. Give recipe, step, and problem.'])
        const { recipe, step, problem } = parsed.output
        if (!await options.rejectCode(recipe, step, problem))
          return problemsResult([`This computer keeps no code for a step "${step}" of a recipe with the id "${recipe}". Read the recipe for its id and the names in \`locals\`. A step without code comes to you at its next run.`])
        return JSON.stringify({ status: 'rejected', note: 'This computer does not run that code any more. Run the script again, and the step comes to you.' })
      },
    }),
  ]
}
