import type { Conversation } from '@proj-airi/core-agent'

import type { GenerateText } from '../generate-text'

/**
 * What the model must do beyond the OpenUI Lang rules of the catalog prompt.
 *
 * The catalog prompt teaches a chat that builds whole apps, so it tells the model to call tools first and offers forms.
 * A card only shows one stored result, and the app saves it to show later results of the same tool.
 */
export const TOOL_CARD_INSTRUCTIONS = [
  'You design a card that shows the result of one tool call in a chat app.',
  'The app saves the card and shows with it every later result of the same tool that has the same top-level fields, so the card must work for other results of this shape.',
  'Results of the tool with other top-level fields get their own cards.',
  'You cannot call the tool of the card. The user message gives the result of one call as a sample. A result can be an object, a list, or text.',
  'Read the result with exactly one Query, for example `data = Query("tool_name", {}, {items: []})`. The app answers that Query with the result of each call.',
  'Read every value from the Query. Never copy values of the sample into the program.',
  'Do not use Mutation, forms, or $variables.',
  'Show first what a person wants to know. Leave out ids, hashes, and internal fields unless they matter to a person.',
  'Write every label and the name in the language that the user message names.',
  'Reply with a line `Name: ` and a name of at most four words for this kind of result, for example `Pending approval` or `Timed out`. The name tells this kind apart from the other kinds of results of the tool.',
  'Then write one sentence that says what the card shows, then the program in one ```openui-lang fence.',
].join('\n')

/** One call of a tool, as the model sees it. */
export interface ToolCardRequest {
  /** The OpenUI Lang rules and the component signatures of the app's card catalog. */
  catalogPrompt: string
  /** The tool name that the program queries: the registered name, or `server::tool` for an MCP tool. */
  key: string
  /** What the tool does. An MCP tool called through the MCP proxy has no description in the app. */
  description?: string
  /** The arguments of this call, as the chat model sent them. */
  args: string
  /** What this call does and why, in the words of the chat model. It is about this call only, not every call of the tool. */
  summary?: string
  /** The result of this call, in full. */
  result: unknown
  /** The language of the labels, as a name that the model reads, for example `简体中文`. */
  language: string
}

/** A card that the model made. */
export interface ToolCard {
  /** A short name of the kind of result that the card shows, in the language of its labels, for example `Pending approval`. */
  name: string
  /** One sentence that says what the card shows. */
  description: string
  /** The OpenUI Lang program. It reads the call result through `Query(key)`. */
  program: string
}

const FENCE_PATTERN = /```[^\n]*\n([\s\S]*?)```/
/** The name line of a reply. A model can mark the label bold, so the stars do not count. */
const NAME_PATTERN = /^name:(.*)$/i

/**
 * Reads the name, the sentence, and the fenced program of a reply. A reply without a fence throws. A reply without a
 * name line reads as an empty name.
 */
export function readToolCardReply(reply: string): ToolCard {
  const match = FENCE_PATTERN.exec(reply)
  const program = match?.[1]?.trim()
  if (!match || !program)
    throw new Error('The card reply has no openui-lang fence')
  const lines = reply.replace(match[0], '').split('\n').map(line => line.replaceAll('*', '').trim()).filter(Boolean)
  const name = lines.map(line => NAME_PATTERN.exec(line)?.[1]?.trim()).find(Boolean) ?? ''
  const description = lines.find(line => !NAME_PATTERN.test(line)) ?? ''
  return { name, description, program }
}

/** The result as the model sees it. The items of a list share one shape, so each list keeps only its first item. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value))
    return value.slice(0, 1).map(shapeOf)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shapeOf(item)]))
  return value
}

function describeCall(request: ToolCardRequest) {
  return [
    `Tool: ${request.key}`,
    ...(request.description ? [`What the tool does: ${request.description}`] : []),
    `Arguments of this call: ${request.args}`,
    ...(request.summary ? [`Why the chat model made this call: ${request.summary}`] : []),
    `Labels language: ${request.language}`,
    'Result of this call, with only the first item of each list:',
    JSON.stringify(shapeOf(request.result), null, 2),
  ].join('\n')
}

/** Builds the request that makes one card. */
export function createToolCardConversation(request: ToolCardRequest): Conversation {
  return { turns: [
    { id: 'tool-card-catalog', type: 'system', authority: 'system', content: [{ type: 'text', text: request.catalogPrompt }] },
    { id: 'tool-card-instructions', type: 'system', authority: 'system', content: [{ type: 'text', text: TOOL_CARD_INSTRUCTIONS }] },
    { id: 'tool-card-call', type: 'user', content: [{ type: 'text', text: describeCall(request) }] },
  ] }
}

export interface ToolCardAgentOptions {
  /** Sends the request to the selected chat model. */
  generateText: GenerateText
  /**
   * Checks a program with the app's catalog and the result. Returns the problems, empty when the program renders as written.
   * The model reads each problem in the fix round, so a problem names the statement and the fix.
   */
  validate: (program: string) => string[] | Promise<string[]>
  /** Tools that the model can use while it writes, for example an icon search. */
  tools?: Parameters<GenerateText>[2]
}

/**
 * Makes a card for the result of one tool call with a chat model.
 *
 * Use when:
 * - The chat shows a call of a tool that has no widget of its own.
 * - An eval measures how well a model writes cards.
 *
 * Returns:
 * - `make`, which resolves to the card. When the first reply has problems, the model gets them and one more try.
 *   It rejects when a request fails, a reply has no program, or the second reply still has problems.
 */
export function createToolCardAgent(options: ToolCardAgentOptions) {
  async function problemsOf(card: ToolCard) {
    return [
      ...(card.name ? [] : ['The reply has no `Name: ` line with a short name of this kind of result.']),
      ...await options.validate(card.program),
    ]
  }

  async function make(request: ToolCardRequest, signal: AbortSignal): Promise<ToolCard> {
    const conversation = createToolCardConversation(request)
    const reply = await options.generateText(conversation, signal, options.tools)
    const card = readToolCardReply(reply)
    const problems = await problemsOf(card)
    if (problems.length === 0)
      return card

    // The fix round shows the model its own reply and what the parser found, so it changes only what is wrong.
    const fix = [
      'Your reply:',
      reply,
      'The app could not use the reply as written:',
      ...problems.map(problem => `- ${problem}`),
      'Reply again with the name line, the sentence, and the whole fixed program.',
    ].join('\n')
    const fixed = readToolCardReply(await options.generateText({ turns: [
      ...conversation.turns,
      { id: 'tool-card-fix', type: 'user', content: [{ type: 'text', text: fix }] },
    ] }, signal, options.tools))
    const remaining = await problemsOf(fixed)
    if (remaining.length > 0)
      throw new Error(`The card reply still has problems: ${remaining.join('; ')}`)
    return fixed
  }

  return { make }
}
