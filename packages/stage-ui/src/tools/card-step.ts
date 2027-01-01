import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { CardStepAnswer, CardStepRequest } from '../stores/chat/card-scripts'
import type { ApprovalRequest } from './approval'

import { errorMessageFrom } from '@moeru/std'
import { tool } from '@xsai/text'
import { description, minLength, nullable, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { CARD_STEP_TOOL_NAME } from '../libs/bubble-cards/card-step'
import { problemsOfStepCode } from '../libs/bubble-cards/recipe-card-check'
import { approvalProblems, approvalSettled, requestApproval } from './approval'

export { CARD_STEP_TOOL_NAME }

const cardStepParameters = strictObject({
  step: pipe(string(), minLength(1), description('The id of the step that waits, as its message gives it.')),
  code: nullable(pipe(string(), minLength(1), description('The code that does the step on this computer from now on. Null when no code can do it.'))),
  result: nullable(pipe(string(), description('The result of the step as JSON text, when you did it yourself this time. Null with code.'))),
  problem: nullable(pipe(string(), description('Why the step cannot be done. The script then goes on without it. Null otherwise.'))),
})

/** What the model reads after an answer without code, which needs no approval. */
const ANSWERED = JSON.stringify({ status: 'answered' })

/** The approval card of the code of a step: what the code does, and the code. */
function stepRequestOf(request: CardStepRequest, code: string, does: string): ApprovalRequest {
  return {
    kind: 'card-step',
    subject: `${request.recipeId}:${request.name}`,
    labels: {
      titleKey: 'stage.chat.reply-approval.card-step.title',
      approveKey: 'stage.chat.reply-approval.card-step.approve',
      rejectKey: 'stage.chat.reply-approval.card-step.reject',
      reviseKey: 'stage.chat.reply-approval.card-step.revise',
    },
    units: [{
      rows: [
        { text: request.recipe, meta: [request.name], body: does, details: [{ textKey: 'stage.chat.reply-approval.card-step.only-here' }] },
        { body: code, inset: true },
      ],
    }],
  }
}

/**
 * Creates the tool that answers a step of this computer, which a card script waits for. Code goes to the owner on an
 * approval card first, with the words of `describe`, which reads the code apart from the model that wrote it. After the
 * approval, this computer keeps the code, and the script runs it at once. Code that fails comes back as a new step.
 */
export async function createCardStepTool(options: {
  stepOf: (id: string) => Promise<CardStepRequest | undefined>
  answer: (id: string, answer: CardStepAnswer) => Promise<'taken' | 'kept' | 'gone'>
  /** Says in one sentence what the code does. Undefined when no model answered. */
  describe: (request: CardStepRequest, code: string, signal?: AbortSignal) => Promise<string | undefined>
}): Promise<ExecutableTool[]> {
  return [
    tool({
      name: CARD_STEP_TOOL_NAME,
      description: [
        'Answers a step that a card script waits for on this computer. A message of the card names the step, what it does, and its input. Use this tool only for such a message. First read the recipe with `builtIn_readRecipe`, because its manual has the rules that the step obeys.',
        'Give code when code can do the step, so the card does it alone the next time. First find out with your tools what this computer has, for example which command plays a sound. Prefer a command of the system to a program that is not installed. Pick one that can do all that the description says, also the changes while it runs.',
        'The code is a module for QuickJS: `export default async ({ input, call }) => { ... }`. `input` is the input of the step, and the value that the function returns is its result. `await call(tool, args)` calls a tool of this computer by its server and its name, for example `call("airi-terminal::terminal_exec", { command })`, or a tool of a connected MCP server.',
        'A command gives `{ exitCode, stdout, stderr }`. It throws when its exit code is not 0. It starts in the folder of the recipe, and it has no time limit, so give no `timeoutMs`. The step ends when its command ends, and a stop of the card stops the command, so never put a command in the background.',
        'When the input names a file that the step follows, the command reads that file again and again while it runs, and takes each change at once. Use one command that runs until the step ends.',
        'When the work fails, let the code throw. Only an error brings the step back to you, and a result that tells of a failure reaches the card as a success.',
        'Read every path and every changing value from `input`, and quote it for the shell. A path can start with `~`, which the shell does not open inside quotes, so put `"$HOME"` in its place. The code runs again with other input.',
        'The owner sees the code on an approval card. After the approval the script goes on with it. When the code fails, the card sends you the step again with the error. The code also counts when the owner used the card meanwhile, so always give it, and never ask the owner to keep still.',
        'Give result instead of code only when no code can do the step, for example when it needs your judgment each time. Do the step with your tools first, then give its result. Give problem when the step cannot be done here at all.',
        'A command of yours can wait for the approval of the owner, and its result comes in your next turn. Then end your reply without an answer, because the step waits for you. When the owner declines such a check, write the code from what you know, because the owner reads it before it runs.',
      ].join('\n'),
      inputSchema: await toJsonSchema(cardStepParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const toolCallId = executeOptions?.callId ?? ''
        const abortSignal = executeOptions?.signal
        const parsed = safeParse(cardStepParameters, rawInput)
        if (!parsed.success)
          return approvalProblems(['The input does not match the schema. Give step, and one of code, result, and problem. The others are null.'])
        const { step, code, result, problem } = parsed.output
        if ([code, result, problem].filter(value => value !== null).length !== 1)
          return approvalProblems(['Give exactly one of code, result, and problem. The others are null.'])
        const request = await options.stepOf(step)
        if (!request)
          return approvalProblems([`No step has the id "${step}". AIRI started again since its message, so wait until the card sends the step again.`])
        const gone = approvalProblems([`The script of the step "${request.name}" stopped meanwhile, so nothing waits for this answer. Code still counts, because this computer keeps it for the next run.`])
        if (problem !== null)
          return await options.answer(step, { problem }) === 'taken' ? ANSWERED : gone
        if (result !== null) {
          let value: unknown
          try {
            value = JSON.parse(result)
          }
          catch {
            return approvalProblems(['The result is not JSON text.'])
          }
          return await options.answer(step, { result: value }) === 'taken' ? ANSWERED : gone
        }
        // The owner reads code that can run. Broken code goes back to the character first.
        const problems = await problemsOfStepCode(code!)
        if (problems.length)
          return approvalProblems(problems)
        const does = await options.describe(request, code!, abortSignal).catch((error: unknown) => {
          console.warn('[cards] No model described the code of a step:', errorMessageFrom(error))
          return undefined
        })
        const decision = await requestApproval(toolCallId, stepRequestOf(request, code!, does ?? request.does), abortSignal)
        const taken = decision?.approved ? await options.answer(step, { code: code!, does }) : undefined
        return approvalSettled(toolCallId, decision, taken === 'taken'
          ? 'This computer keeps the code, and the script goes on with it. When it fails, the card sends you the step again.'
          : 'This computer keeps the code. The script stopped meanwhile, so the next press on the card runs it.')
      },
    }),
  ]
}
