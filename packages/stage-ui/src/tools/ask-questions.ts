import type { ChatSlicesChoices, ToolContent } from '@proj-airi/core-agent'
import type { ExecutableTool, JSONSchema7 } from '@xsai/text'

import { tool } from '@xsai/text'
import { array, description, literal, maxLength, minLength, nullable, object, parseJson, pipe, safeParse, strictObject, string, union } from 'valibot'
import { toJsonSchema } from 'xsschema'

export const ASK_QUESTIONS_TOOL_NAME = 'builtIn_askQuestions'

/**
 * - Up to six questions ask for all that a usual request needs in one reply. One question shows at a time, so six
 *   questions take no more room than one.
 * - Two to four answers make a choice. More answers read as a list to scroll.
 * - A header of up to 12 characters keeps the tab of each question short.
 */
const QUESTIONS = { min: 1, max: 6 }
const ANSWERS = { min: 2, max: 4 }
const HEADER_MAX_LENGTH = 12

/**
 * What the tool returns. The model reads it as JSON, and the record of a call reads its status.
 * - `shown`: the questions show under the reply.
 * - `problems`: the questions do not fit. The model fixes them and calls again.
 */
type AskQuestionsResult
  = | { status: 'shown' }
    | { status: 'problems', problems: string[] }

// A strict OpenAI-compatible provider rejects a tool whose properties are not all required, so `description` is nullable
// instead of optional.
const choiceParameters = strictObject({
  label: pipe(string(), description('The answer as the owner would say it. Short.')),
  description: nullable(pipe(string(), description('A short line that explains the answer, or null.'))),
})
const questionParameters = strictObject({
  header: pipe(string(), maxLength(HEADER_MAX_LENGTH), description(`A short name of the question, at most ${HEADER_MAX_LENGTH} characters, for example "Budget".`)),
  question: pipe(string(), description('The question, as one sentence.')),
  options: pipe(array(choiceParameters), minLength(ANSWERS.min), maxLength(ANSWERS.max), description(`${ANSWERS.min} to ${ANSWERS.max} likely answers.`)),
})
const askQuestionsParameters = strictObject({
  questions: pipe(array(questionParameters), minLength(QUESTIONS.min), maxLength(QUESTIONS.max), description(`${QUESTIONS.min} to ${QUESTIONS.max} questions.`)),
})

const askQuestionsResultSchema = union([
  object({ status: literal('shown') }),
  object({ status: literal('problems'), problems: array(string()) }),
])

// A finished call holds its arguments and its result as JSON text. The arguments also hold the summary that every call
// carries (see `stores/ai/chat-llm/tool-call-summary`), so the record reads only the questions.
const recordedInputSchema = pipe(string(), parseJson(), object({
  questions: array(object({ ...questionParameters.entries, options: array(object(choiceParameters.entries)) })),
}))
const recordedResultSchema = pipe(string(), parseJson(), askQuestionsResultSchema)

/** The questions of a finished call. A call whose questions had problems adds nothing, and the model reads why. */
function questionsOf(args: string, result: unknown): ChatSlicesChoices[] {
  const input = safeParse(recordedInputSchema, args)
  const outcome = safeParse(recordedResultSchema, result)
  if (!input.success || !outcome.success || outcome.output.status !== 'shown')
    return []
  return [{
    type: 'choices',
    questions: input.output.questions.map(question => ({
      header: question.header.trim(),
      question: question.question.trim(),
      options: question.options.map(option => ({
        label: option.label.trim(),
        ...(option.description?.trim() ? { description: option.description.trim() } : {}),
      })),
    })),
  }]
}

/**
 * The questions of a reply as text, for places that cannot show them, such as copy and cloud sync: each question on its
 * line, with the labels of its answers.
 */
export function questionsText(choices: ChatSlicesChoices) {
  return choices.questions.map(question => `${question.question} (${question.options.map(option => option.label).join(' / ')})`).join('\n')
}

/** Calls of the tool add the questions to the reply in place of the call. */
export const askQuestionsContent: ToolContent = { kind: 'choices', contentOf: questionsOf }

/**
 * The part of the system prompt that says when to ask with answers. A question that the model asks in text otherwise
 * leaves the owner to type the answer, and several questions take several turns.
 *
 * A model that failed with tools gets no tools, so the part applies only while the tool is in the list, as the part
 * about cards does. Without the tool, the questions go in the text.
 */
export function composeAskQuestionsPrompt() {
  return [
    '',
    '',
    `Questions. When ${ASK_QUESTIONS_TOOL_NAME} is in your tools and you need to ask the owner something that has a few likely answers, call it, so the owner answers with taps. Without the tool, ask in your text.`,
    `Before you ask, plan your whole answer, also what you will search for it. Then ask every question that the answer depends on in one call, up to ${QUESTIONS.max} questions.`,
    'With the tool, your text says in one short sentence what you want to know, because it is spoken. The questions and their answers show under your reply, so do not repeat them in your text.',
    'Never guess a memory change. If the answer is missing or unclear, leave the memory unchanged.',
    'For ordinary replies, state any assumptions about missing details. Do not ask a second round to make your answer more exact.',
  ].join('\n')
}

/**
 * Creates the tool that asks the owner questions with answers to pick. It needs no program, so asking costs one call.
 *
 * Use when:
 * - The reply needs answers of the owner that have a few likely values.
 *
 * Returns:
 * - The tool. A call with fitting questions returns that they show. Otherwise it returns what to fix.
 */
export async function createAskQuestionsTool(): Promise<ExecutableTool[]> {
  return [
    tool({
      name: ASK_QUESTIONS_TOOL_NAME,
      description: [
        `Asks the owner ${QUESTIONS.min} to ${QUESTIONS.max} questions under your reply, each with ${ANSWERS.min} to ${ANSWERS.max} answers to pick. The owner can also write an answer of their own. All the answers come back in the next message of the owner.`,
        `Give each question a short header, at most ${HEADER_MAX_LENGTH} characters. Write each answer as the owner would say it, and keep it short. Add a description only when the answer needs one.`,
      ].join('\n'),
      inputSchema: await toJsonSchema(askQuestionsParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(askQuestionsParameters, rawInput)
        const problems: string[] = []
        if (!parsed.success) {
          problems.push(...parsed.issues.map(issue => `${issue.path?.map(item => item.key).join('.') ?? 'questions'}: ${issue.message}`))
        }
        else if (parsed.output.questions.some(question => !question.header.trim() || !question.question.trim() || question.options.some(option => !option.label.trim()))) {
          problems.push('Every question needs a header, the question, and a label for each answer.')
        }
        const result: AskQuestionsResult = problems.length > 0 ? { status: 'problems', problems } : { status: 'shown' }
        return JSON.stringify(result)
      },
    }),
  ]
}
