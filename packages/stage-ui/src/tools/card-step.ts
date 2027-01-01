import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import type { CardStepAnswer, CardStepRequest, CardTrialRun } from '../stores/chat/card-scripts'
import type { ApprovalDecision, ApprovalRequest } from './approval'
import type { CodeEdit } from './code-edits'

import { errorMessageFrom } from '@moeru/std'
import { tool } from '@xsai/text'
import { array, description, minLength, nullable, pipe, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { CARD_STEP_TOOL_NAME, REDO_CARD_STEP_TOOL_NAME } from '../libs/bubble-cards/card-step'
import { problemsOfStepCode } from '../libs/bubble-cards/recipe-card-check'
import { amendApproval, approvalProblems, approvalSettled, requestApproval, settleApproval } from './approval'
import { codeEditSchema, editCode } from './code-edits'

const cardStepParameters = strictObject({
  step: pipe(string(), minLength(1), description('The id of the step that waits, as its message gives it.')),
  code: nullable(pipe(string(), minLength(1), description('The whole code that does the step on this computer from now on. Null with edits, and when no code can do it.'))),
  edits: nullable(pipe(array(codeEditSchema), minLength(1), description('Changes of the code that the message of the step shows, in order. Null otherwise.'))),
  problem: nullable(pipe(string(), description('Why the step cannot be done. `local` throws it in the script. Null otherwise.'))),
})

const redoParameters = strictObject({
  recipe: pipe(string(), minLength(1), description('The id of the recipe.')),
  step: pipe(string(), minLength(1), description('The name of the step in `locals` of the recipe.')),
  problem: pipe(string(), minLength(1), description('What the step does wrong, as the owner noticed it or as you found out.')),
})

const STEP_LABELS = {
  'card-step': {
    titleKey: 'stage.chat.reply-approval.card-step.title',
    approveKey: 'stage.chat.reply-approval.card-step.approve',
    rejectKey: 'stage.chat.reply-approval.card-step.reject',
    reviseKey: 'stage.chat.reply-approval.card-step.revise',
  },
  'card-step-check': {
    titleKey: 'stage.chat.reply-approval.card-step-check.title',
    approveKey: 'stage.chat.reply-approval.card-step-check.approve',
    rejectKey: 'stage.chat.reply-approval.card-step-check.reject',
    reviseKey: 'stage.chat.reply-approval.card-step-check.revise',
    feedbackKey: 'stage.chat.reply-approval.card-step-check.placeholder',
  },
} as const

/**
 * The card of the code of a step: what the code does, and the code. `card-step` asks whether the code can run, and
 * `card-step-check` asks whether its run worked. With `edits`, the card also shows what changes in the code. `fault` is
 * what went wrong in the run, and the field for changes starts with it.
 */
function stepRequestOf(kind: keyof typeof STEP_LABELS, request: CardStepRequest, code: string, does: string, edits: readonly CodeEdit[], fault?: string): ApprovalRequest {
  return {
    kind,
    subject: `${request.recipeId}:${request.name}`,
    labels: STEP_LABELS[kind],
    ...(fault ? { draft: fault } : {}),
    units: [{
      rows: [
        { text: request.recipe, meta: [request.name], body: does },
        ...(fault ? [{ tag: { textKey: 'stage.chat.reply-approval.card-step-check.fault' }, body: fault }] : []),
        ...edits.map(({ find, replace }) => ({ before: [find], body: replace, inset: true })),
        { body: code, inset: true },
      ],
    }],
  }
}

/** What the character reads when its answer finds no script. */
const GONE = 'The script of the step stopped meanwhile, so nothing waits for this answer. The step comes to you again at its next run.'

/**
 * Creates the tool that answers a step of this computer, which a card script waits for. Code goes to the owner on an
 * approval card first, with the words of `describe`, which reads the code apart from the model that wrote it. After the
 * approval, the script runs the code on trial, and the same card asks the owner whether it worked. Code that throws goes
 * back to the character, and a fault that `faultOf` reads in the run shows on the card. This computer keeps the code
 * after a yes.
 *
 * A second tool takes back code that this computer keeps, because a later run can go wrong without an error.
 */
export async function createCardStepTool(options: {
  /** The step that waits under an id. Undefined when no script waits for it any more. */
  stepOf: (id: string) => Promise<CardStepRequest | undefined>
  /** Gives the answer to the scripts that wait. False when none does any more. */
  answer: (id: string, answer: CardStepAnswer) => Promise<boolean>
  /** Says in one sentence what the code does. Undefined when no model answered. */
  describe: (request: CardStepRequest, code: string, signal?: AbortSignal) => Promise<string | undefined>
  /** What keeps the code from doing its step, as its run shows. Undefined when nothing does, and when no model answered. */
  faultOf: (request: CardStepRequest, code: string, run: CardTrialRun, signal?: AbortSignal) => Promise<string | undefined>
  /** The code on trial, once it starts its first call or once it ended. Undefined when `signal` aborts first. */
  trialRunOf: (id: string, until: 'start' | 'end', signal?: AbortSignal) => Promise<CardTrialRun | undefined>
  settleTrial: (id: string, decision: ApprovalDecision | undefined) => Promise<void>
  /** Whether the session has the tool that reads a recipe. The session of a background recipe has none. */
  readsRecipes: boolean
  /** Takes back the code that this computer keeps for a step. False when it keeps none. */
  rejectCode: (recipeId: string, step: string, problem: string) => Promise<boolean>
}): Promise<ExecutableTool[]> {
  return [
    tool({
      name: CARD_STEP_TOOL_NAME,
      description: [
        `Answers a step that a card script waits for on this computer. A message of the card names the step, what it does, and its input. Use this tool only for such a message. The manual of the recipe has the rules that the step obeys.${options.readsRecipes ? ' When you do not see the manual, read the recipe with \`builtIn_readRecipe\` first.' : ''}`,
        'Give code, so the card does the step alone the next time. First find out with your tools what this computer has. Prefer a command of the system to a program that is not installed. Pick one that can do all that the description says.',
        'The code is a module for QuickJS: `export default async ({ input, call }) => { ... }`. `input` is the input of the step, and the value that the function returns is its result. `await call(tool, args)` calls a tool by its server and its name, as `server::tool`. `airi-terminal::terminal_exec` runs a shell command with the argument `command`, and the tools of each connected MCP server work the same way.',
        '`call` gives the output alone, without the parts that you see around it when you use the tool yourself. A command gives `{ exitCode, stdout, stderr }`. Another tool gives its structured content, or else its text.',
        'A command throws when its exit code is not 0. It starts in the folder of the recipe, and it has no time limit, so give no `timeoutMs`. The step ends when its command ends, and a stop of the card stops the command, so never put a command in the background.',
        'When the work fails, let the code throw. Only an error brings the step back to you, and a result that tells of a failure reaches the card as a success.',
        'Read every path and every changing value from `input`, and quote it for the shell. A path can start with `~`, which the shell does not open inside quotes, so put `"$HOME"` in its place. The code runs again with other input.',
        'The owner sees the code on an approval card. After the approval the code runs on trial, and the owner says whether it worked. This computer keeps only code that worked. Otherwise the result of this call says what went wrong, and you repair the code for the same step. When kept code fails later, the card sends you the step again with the error.',
        'Give problem when the step cannot be done here at all.',
        'A command of yours can wait for the approval of the owner, and its result comes in your next turn. Then end your reply without an answer, because the step waits for you. When the owner declines such a check, write the code from what you know, because the owner reads it before it runs.',
      ].join('\n'),
      inputSchema: await toJsonSchema(cardStepParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const toolCallId = executeOptions?.callId ?? ''
        const abortSignal = executeOptions?.signal
        const parsed = safeParse(cardStepParameters, rawInput)
        if (!parsed.success)
          return approvalProblems(['The input does not match the schema. Give step, and one of code, edits, and problem. The others are null.'])
        const { step, code: whole, edits, problem } = parsed.output
        if ([whole, edits, problem].filter(value => value !== null).length !== 1)
          return approvalProblems(['Give exactly one of code, edits, and problem. The others are null.'])
        const request = await options.stepOf(step)
        if (!request)
          return approvalProblems([GONE])
        if (problem !== null)
          return await options.answer(step, { problem }) ? JSON.stringify({ status: 'answered' }) : approvalProblems([GONE])
        const edited = edits ? editCode(request.failed?.code ?? '', edits, 'edits') : { code: whole! }
        if ('problem' in edited)
          return approvalProblems([edited.problem])
        const { code } = edited
        // The owner reads code that can run. Broken code goes back to the character first.
        const problems = await problemsOfStepCode(code)
        if (problems.length)
          return approvalProblems(problems)
        const does = await options.describe(request, code, abortSignal).catch((error: unknown) => {
          console.warn('[cards] No model described the code of a step:', errorMessageFrom(error))
          return undefined
        }) ?? request.does
        const decision = await requestApproval(toolCallId, stepRequestOf('card-step', request, code, does, edits ?? []), abortSignal, { alone: true })
        if (!decision?.approved) {
          // Without a request for other code, nobody answers the step any more, so its script stops.
          if (!decision?.feedback)
            await options.answer(step, { declined: true })
          return approvalSettled(toolCallId, decision, '')
        }
        if (!await options.answer(step, { code }))
          return approvalSettled(toolCallId, decision, GONE)
        // The question comes with the first call of the code, because a run can take minutes. Until then the owner decides
        // on that call.
        const begun = await options.trialRunOf(step, 'start', abortSignal)
        if (begun?.state === 'declined' || begun?.state === 'stopped') {
          const refused = begun.state === 'declined' ? { approved: false } : undefined
          await options.settleTrial(step, refused)
          return approvalSettled(toolCallId, refused ?? decision, GONE)
        }
        const questionOf = (fault?: string) => stepRequestOf('card-step-check', request, code, does, edits ?? [], fault)
        const check = requestApproval(toolCallId, questionOf(), abortSignal, { alone: true })
        const answered = new AbortController()
        let run: CardTrialRun | undefined
        void options.trialRunOf(step, 'end', answered.signal).then(async (ended) => {
          run = ended
          if (ended?.state === 'declined')
            return settleApproval(toolCallId, { approved: false })
          const fault = ended?.state === 'done' ? await options.faultOf(request, code, ended, answered.signal) : ended?.error
          if (!fault || answered.signal.aborted)
            return
          amendApproval(toolCallId, questionOf(fault))
          if (ended?.state === 'failed')
            settleApproval(toolCallId, { approved: false, feedback: fault })
        }).catch(error => answered.signal.aborted || console.warn('[cards] No model read the run of a step:', errorMessageFrom(error)))
        const verdict = await check
        answered.abort()
        await options.settleTrial(step, verdict)
        return approvalSettled(toolCallId, verdict, 'This computer keeps the code, and the script goes on.', 'The reply stopped before the owner confirmed the run, so this computer does not keep the code. The step comes to you again at its next run.', feedback => [
          `The code ran and did not do the step: ${feedback}`,
          ...(run ? [`Its calls and what they gave: ${JSON.stringify(run.calls)}`] : []),
          `This computer did not keep the code. Call this tool again for the step "${step}" with edits of that code, or with other code.`,
        ].join('\n'))
      },
    }),
    tool({
      name: REDO_CARD_STEP_TOOL_NAME,
      description: [
        'Takes back the code that this computer keeps for a step of a recipe. Use it when the step runs without an error and does not do its work, as the owner noticed it or as you found out.',
        'The step then comes to you as a message at its next run, with the old code and the problem. So run the script again after this call, with `builtIn_cardEvent` or with a press of the owner.',
      ].join('\n'),
      inputSchema: await toJsonSchema(redoParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(redoParameters, rawInput)
        if (!parsed.success)
          return approvalProblems(['The input does not match the schema. Give recipe, step, and problem.'])
        const { recipe, step, problem } = parsed.output
        if (!await options.rejectCode(recipe, step, problem))
          return approvalProblems([`This computer keeps no code for a step "${step}" of a recipe with the id "${recipe}". Read the recipe for its id and the names in \`locals\`. A step without code comes to you at its next run.`])
        return JSON.stringify({ status: 'rejected', note: 'This computer does not run that code any more. Run the script again, and the step comes to you.' })
      },
    }),
  ]
}
