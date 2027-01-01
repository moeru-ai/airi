import type { ContextUpdate, MetadataEventSource, WebSocketEventInputs } from '@proj-airi/server-shared/types'

import type { AssistantTurn, UserTurn } from '../messages/types'
import type { DecisionAction, DecisionQuestion, RecipeDecision } from '../runtime/recipe'

export interface TextContentPart {
  type: 'text'
  text: string
}

export interface ImageContentPart {
  type: 'image_url'
  image_url: {
    url: string
    detail?: 'auto' | 'low' | 'high'
  }
}

export interface InputAudioContentPart {
  type: 'input_audio'
  input_audio: {
    data: string
    format: 'wav' | 'mp3'
  }
}

export interface FileContentPart {
  type: 'file'
  file: {
    file_data?: string
    file_id?: string
    filename?: string
  }
}

export type CommonContentPart
  = | TextContentPart
    | ImageContentPart
    | InputAudioContentPart
    | FileContentPart

export interface RefusalContentPart {
  type: 'refusal'
  refusal: string
}

export interface CompletionToolCall {
  toolCallType: 'function'
  toolCallId: string
  toolName: string
  args: string
}

export interface ChatToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface SystemMessage {
  role: 'system'
  content: string | TextContentPart[]
  name?: string
}

export interface DeveloperMessage {
  role: 'developer'
  content: string | TextContentPart[]
  name?: string
}

export interface UserMessage {
  role: 'user'
  content: string | CommonContentPart[]
  name?: string
}

export interface AssistantMessage {
  role: 'assistant'
  content?: string | Array<TextContentPart | RefusalContentPart> | null
  refusal?: string | null
  name?: string
  tool_calls?: ChatToolCall[]
  reasoning?: string
  reasoning_content?: string
}

export interface ToolMessage {
  role: 'tool'
  tool_call_id: string
  content: string | CommonContentPart[]
}

export type Message = SystemMessage | DeveloperMessage | UserMessage | AssistantMessage | ToolMessage

export interface ChatSlicesText {
  type: 'text'
  text: string
}

export interface ChatSlicesToolCall {
  type: 'tool-call'
  toolCall: CompletionToolCall
}

export interface ChatSlicesToolCallResult {
  type: 'tool-call-result'
  id: string
  isError?: boolean
  result?: string | CommonContentPart[]
}

/** A local catalog ID. Renderers never treat this value as an image URL. */
export interface ChatSlicesSticker {
  type: 'sticker'
  stickerId: string
}

/**
 * A card that the model drew as part of its answer. The host draws `program`. Places that cannot draw it, such as copy,
 * cloud sync, and export, use `text`.
 */
export interface ChatSlicesCard {
  type: 'card'
  program: string
  /** The card as plain text: the answer and its key values. */
  text: string
}

/**
 * Questions that the reply asks the owner, each with the answers that the owner can pick. The host shows them under the
 * reply, and the answers go back as the next message of the owner. Places that cannot show them, such as copy and cloud
 * sync, use the questions and the labels.
 */
export interface ChatSlicesChoices {
  type: 'choices'
  questions: ChatQuestion[]
  /**
   * The answers that the owner sent, one for each question. An empty answer is a question that the owner skipped.
   * Questions without answers have no answers yet.
   */
  answers?: string[]
}

/** One question of {@link ChatSlicesChoices}. */
export interface ChatQuestion {
  /** A short name of the question, for example "Budget". The answer of the owner goes back under it. */
  header: string
  question: string
  options: ChatChoice[]
}

/** One answer of a {@link ChatQuestion}. */
export interface ChatChoice {
  label: string
  /** A short gray line under the label. */
  description?: string
}

/**
 * Content of a reply that the card of its kind draws. A tool call, a recipe, or an extension adds it. Places that cannot
 * draw it, such as copy, cloud sync, export, the model, and a chat without a card for the kind, use `text`.
 * See `docs/ai/adr/2026-12-15-bubble-cards.md`.
 */
export interface ChatSlicesPart {
  type: 'part'
  /** Given by the producer. It stays the same while the reply streams and after the reply is stored. */
  id: string
  /** An official kind has no prefix, for example `image`. An extension prefixes its own kinds with its extension id. */
  kind: string
  /** What the producer made, as JSON. The card of the kind owns its shape. Nothing writes it after the part is stored. */
  data: unknown
  /**
   * What the card wrote back, for example the moves of a game. The model never reads `data` and `state`, so a secret
   * from the model lives here and never in `text`.
   */
  state?: unknown
  /** The part as plain text, written again with each `state`. Copy, sync, search, and the model read it. */
  text: string
  /** True after the card of the part said that its activity is over. The part keeps its look and takes no more events. */
  ended?: true
  /**
   * The ledger of the cards that runs the part: one profile on one device. Sync can bring the part to another device,
   * which shows it and runs nothing, because its timers and its work stay in the ledger that runs it.
   */
  runner?: string
  /**
   * The version of `state` and `text`: the id of the write that the card runtime stored last. A write names the version
   * that its event read, and the chat takes it only on that version, so an older write never lands after a newer one.
   */
  rev?: string
  /** The calls that the scripts of the card made last, the oldest first. AIRI writes them, and the card cannot. */
  calls?: ChatPartCall[]
  /** A timer of the card that the part keeps. The card runtime reads it once into the timers of the device, where new timers live. */
  wake?: ChatPartWake
}

/**
 * A call that a script of a card made, as AIRI ran it. The part holds its name and its state, which follow the chat to
 * other devices. Its arguments and its result stay on the device that ran it.
 */
export interface ChatPartCall {
  id: string
  /**
   * The name of a tool with its server, for example `mail::list_unread`, or a helper of the scripts: `ask`, `fetch`,
   * `writeFile`, and `readFile`. `step` is a step that went to the character, and `script` is the script itself, which
   * failed outside its calls.
   */
  tool: string
  /** `waiting` waits for the owner or the character. `unknown` was cut off, for example by a quit. */
  state: 'running' | 'waiting' | 'done' | 'error' | 'stopped' | 'unknown'
  /** When the run of the script started, in milliseconds. The record groups the calls of one run by it. */
  run: number
}

/** A part of a reply as its card showed it at a moment. */
export interface ChatCardSnapshot {
  id: string
  kind: string
  text: string
}

/** An event that a card asked for, at a time. See "Every change of a part goes through its card" in the bubble-card ADR. */
export interface ChatPartWake {
  /** When the event fires, in milliseconds since the Unix epoch. */
  at: number
  name: string
  value?: unknown
  /** The calls of the model or the network that the press of the owner before it still allows. */
  allows?: Array<'ask' | 'fetch' | 'report'>
}

/** Content that a tool call adds to a reply in place of the call. */
export type ChatSlicesToolContent = ChatSlicesCard | ChatSlicesChoices | ChatSlicesPart

export type ChatSlices = ChatSlicesText | ChatSlicesToolCall | ChatSlicesToolCallResult | ChatSlicesSticker | ChatSlicesToolContent

export interface ChatAssistantMessage extends AssistantMessage {
  /** True when transport failure ended this locally preserved response before completion. */
  interrupted?: true
  /**
   * Set on a reply to a stored notice. Like the notice, it never syncs to the cloud.
   * `turnId` identifies the send. `source` names what sent the notice.
   */
  proactive?: { turnId: string, source: string }
  /** Sources returned by the provider, separate from text consumed by speech. */
  citations?: import('../messages/types').Citation[]
  search?: { id: string, status: 'in_progress' | 'searching' | 'completed' | 'failed' }
  /**
   * The kind of content that a tool call is about to add, from the moment the model starts the call until the content
   * arrives or the model writes on. Only a reply that is still written uses it.
   */
  pendingContent?: string
  /**
   * The tools of the calls that the model started and that have not joined the reply yet, in the order that they
   * started. The arguments of a call can take long, for example the code of a recipe, so the chat can show that the
   * reply goes on. The calls of one step join together when the step ends. Only a reply that is still written uses it.
   */
  pendingCalls?: string[]
  slices: ChatSlices[]
  tool_results: {
    id: string
    isError?: boolean
    result?: string | CommonContentPart[]
    /**
     * The decisions of recipes whose questions this result shows, by recipe, with the actions of their answers. Only the
     * host reads them, to know which version of a question the model saw in a later request. No request carries them.
     */
    decisions?: Record<string, RecipeDecision>
  }[]
  /**
   * Exact provider messages that xsAI added for this assistant turn.
   *
   * The chat UI keeps one aggregated assistant message. Tool loops can contain
   * multiple assistant and tool messages, so this transcript preserves their
   * protocol order for the next provider request.
   */
  providerTranscript?: Message[]
  /** Portable turn history and adapter-owned continuation data. */
  generationTranscript?: AssistantTurn
  categorization?: {
    speech: string
    reasoning: string
  }
}

export type ChatMessage = ChatAssistantMessage | SystemMessage | ToolMessage | UserMessage

/** Identifies one model-facing tool without storing its runtime executor. */
export interface ChatToolReference {
  name: string
}

/**
 * Where a failed send came from, tagged where it was thrown. The error card reads only this, never the error text.
 * See `classifyFailure` for each origin.
 */
export type ChatFailure
  = | { origin: 'setup' }
    | { origin: 'network', timeout?: true }
    | {
      origin: 'upstream'
      status: number
      /** The AIRI service answered, not a service with the owner's own key. The host sets it. */
      official?: true
    }
    | { origin: 'agent-loop' }

export interface ErrorMessage {
  role: 'error'
  /** The error text as it was thrown. The card shows it under its details. */
  content: string
  /** Absent for an error of no known origin and for errors stored before the tag existed. */
  failure?: ChatFailure
}

export interface ContextMessage extends ContextUpdate<Record<string, unknown>, unknown> {
  metadata?: {
    source: MetadataEventSource
  }
  createdAt: number
}

export type ChatHistoryItem = (ChatMessage | ErrorMessage) & {
  context?: ContextMessage
  createdAt?: number
  /**
   * When an assistant message stopped receiving output: at its end, or when it
   * was interrupted. `createdAt` of an assistant message is when it started.
   * Windows that do not run the generation read it, for example to time how
   * long a reply shows.
   */
  completedAt?: number
  id?: string
  /** Vision output stored by image order so later turns can reuse it without copying the image URL. */
  imageDescriptions?: Array<{
    description: string
    imageIndex: number
  }>
  /** ASR results indexed by the audio parts in the original user message. */
  audioTranscripts?: string[]
  /** Message that this message replies to in the same chat session. */
  replyToMessageId?: string
  /** Tools selected for this message. The runtime rebuilds executors from these names. */
  tools?: ChatToolReference[]
  /** The recipes that the owner invoked with this message. They stay with it, so later requests keep following them. */
  invoked?: ChatInvokedRecipe[]
  /**
   * The id of the recipe that the code word of this message named: a pick of the owner, or the recipe that the text
   * named. It stays when the recipe did not start, for example because the owner turned it off. A retry names this
   * recipe again, so another recipe with the code word never takes its place. `invoked` holds only what started.
   */
  commandRecipeId?: string
  /**
   * The text that the card of `commandRecipeId` got: what the owner wrote after the code word, without the name that told
   * the recipe apart. A retry gives the card the same text, also when the names or the code words changed since then.
   */
  commandText?: string
  /**
   * The recipes that the owner invoked with this message, in the field that messages stored before `invoked` keep.
   * `invocationsOf` reads both. New messages store `invoked`.
   */
  skills?: ChatInvokedRecipe[]
  /**
   * Set on a stored notice: text for the conversation that the owner did not write, for example a finished background task.
   * Requests mark it as a notice, so the model never reads it as owner speech.
   */
  notice?: UserTurn['notice']
  /**
   * Set on a message that a card of a recipe wrote: a report, which is also a notice, or a message that the card sent
   * when the owner pressed it. Requests tell the model so. The desktop Host asks for each action of its turn, unless the
   * recipe keeps the mode of the session on that lane.
   */
  sentByCard?: { source: string, recipeId: string }
  /**
   * The parts of earlier replies whose cards changed since the message of the owner before this one, as they showed
   * when this message was stored. Requests read this copy, so a card that changes later never rewrites an earlier turn.
   */
  cards?: ChatCardSnapshot[]
}

/**
 * One recipe that the owner invoked with a message, with one of its code words. The model reads `instructions`, and the
 * chat shows the recipe on the message. `recipeId` names the recipe, so a retry of the message starts the same one.
 * - `steps`: the recipe gave its manual to the conversation. `reference` is what the host read from the code of its cards.
 * - `background`: the recipe runs the message as a task in its own session.
 * - `decision`: the recipe asks the model a question, and the answer picks what follows. `actions` are the actions of
 *   its answers when the message invoked it, so the host takes a later answer only while the recipe keeps both.
 */
export type ChatInvokedRecipe
  = | { kind: 'steps', recipeId?: string, name: string, instructions: string, reference?: string }
    | { kind: 'background', recipeId?: string, name: string, instructions: string }
    | { kind: 'decision', recipeId?: string, name: string, instructions: string, question: DecisionQuestion, actions?: Record<string, DecisionAction> }

export interface ChatStreamEventContext {
  /** Session ownership travels with the event across concurrent turns and renderer transports. */
  sessionId: string
  /** Stable correlation id shared by every hook emitted for one user turn. */
  turnId: string
  message: ChatHistoryItem
  contexts: Record<string, ContextMessage[]>
  composedMessage: Array<Message>
  input?: WebSocketEventInputs
  /** Whether the reply speaks on the host. Scene replies and background tasks stay silent. */
  speaks?: boolean
}

export type ChatStreamEvent
  = | { type: 'before-compose', message: string, sessionId: string, context: Omit<ChatStreamEventContext, 'composedMessage'> }
    | { type: 'after-compose', message: string, sessionId: string, context: ChatStreamEventContext }
    | { type: 'before-send', message: string, sessionId: string, context: ChatStreamEventContext }
    | { type: 'after-send', message: string, sessionId: string, context: ChatStreamEventContext }
    | { type: 'token-literal', literal: string, sessionId: string, context: ChatStreamEventContext }
    | { type: 'token-special', special: string, sessionId: string, context: ChatStreamEventContext }
    | { type: 'stream-end', sessionId: string, context: ChatStreamEventContext }
    | { type: 'assistant-end', message: string, sessionId: string, context: ChatStreamEventContext }
    /** The whole reply so far, after each change. A view in another window shows it as it is, tool calls included. */
    | { type: 'assistant-progress', message: StreamingAssistantMessage, sessionId: string, context: ChatStreamEventContext }
    | { type: 'assistant-message', message: ChatAssistantMessage, sessionId: string, messageText: string, context: ChatStreamEventContext }

export type StreamingAssistantMessage = ChatAssistantMessage & { context?: ContextMessage } & { createdAt?: number, completedAt?: number, id?: string }
