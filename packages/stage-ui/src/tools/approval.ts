import type { GenericSchema, InferOutput } from 'valibot'

import { defineEventa } from '@moeru/eventa'
import { createContext as createBroadcastChannelContext } from '@moeru/eventa/adapters/broadcast-channel'
import { RecipeTokenSchema } from '@proj-airi/server-sdk-shared'
import { array, boolean, lazy, literal, number, object, optional, parseJson, picklist, pipe, record, safeParse, string, union, unknown } from 'valibot'
import { shallowReactive } from 'vue'

/**
 * A text of an approval card, as an i18n key and its params. The card translates it, so a card in the history follows
 * the locale. A param is a plain value, another text, a date, a time of day, or a list of words.
 */
export interface ApprovalText {
  /** A full i18n key, written out, so `pnpm i18n:check` finds it. */
  textKey: string
  params?: Record<string, ApprovalParam>
}

export type ApprovalParam = string | number | ApprovalText | { date: string | number } | { time: string | number } | { list: string[] }

/** The params that are no text. A text can be a param too. */
const valueParamSchemas = [
  string(),
  number(),
  object({ date: union([string(), number()]) }),
  object({ time: union([string(), number()]) }),
  object({ list: array(string()) }),
] as const

const textSchema: GenericSchema<ApprovalText> = object({
  textKey: string(),
  params: optional(record(string(), union([...valueParamSchemas, lazy(() => textSchema)]))),
})

const paramSchema: GenericSchema<ApprovalParam> = union([...valueParamSchemas, textSchema])

/** One row of an approval card. Plain strings are the words of the owner or the model, and show as they are. */
const rowSchema = object({
  /** A short label in front of the row, such as what happens to it. */
  tag: optional(textSchema),
  /** What goes, struck through. */
  before: optional(array(string())),
  /** The main line. */
  text: optional(string()),
  /** Facts about the main line in one light line, such as the kind and the code words of a recipe. */
  meta: optional(array(union([string(), textSchema]))),
  /** The fact under the main line. A long body shows four lines, and the owner can show all of it. */
  body: optional(string()),
  /**
   * Named values under the main line, such as the directory of a command. Each label sits beside its value. A long list
   * shows four fields, and the owner can show all of them.
   */
  fields: optional(array(object({ label: textSchema, value: paramSchema }))),
  /** Small lines under the main line. */
  details: optional(array(union([string(), textSchema]))),
  /** The row is the content of its unit, such as the steps of a recipe. It shows on a light fill. */
  inset: optional(boolean()),
  /**
   * What the approval loses that the owner cannot get back, such as the stored data of a recipe whose change gives it a
   * new shape. The card shows it in red, so the owner reads it before deciding.
   */
  warning: optional(textSchema),
  /**
   * Cards that the request brings, such as the cards of a proposed recipe. Each card draws its example as a preview that
   * the owner can try. A preview asks for each use of a capability, sends nothing, and stores nothing.
   */
  cards: optional(object({
    /** Names the source of the cards in their kinds, so the cards of two requests never meet. */
    id: string(),
    /** A module for QuickJS with the card scripts. */
    module: optional(string()),
    /**
     * The version that the cards show, and the recipe that it belongs to. The card stays in the chat after the change
     * and the recipe are gone, and a block of that version still keeps its code from running.
     */
    version: optional(object({ recipeId: string(), content: optional(string()), signed: optional(RecipeTokenSchema) })),
    cards: array(object({
      name: string(),
      example: object({ data: unknown(), text: string() }),
    })),
  })),
})

const requestSchema = object({
  /** What kind of change the request asks for, such as `memory-share`. Calls of one kind in one batch share one card. */
  kind: string(),
  /**
   * The id of what the request changes, which stays while the owner asks for changes, for example the id of a recipe.
   * The next version of a request with the same subject takes the place of a card that the owner asked to change.
   */
  subject: optional(string()),
  /**
   * The i18n keys of the head and the buttons. Each key takes `count`, the number of units on the card. A request with
   * `reviseKey` lets the owner ask for changes, while the card holds one unit. `feedbackKey` is the placeholder of the field
   * that the owner writes them in. `alwaysKey` lets the owner allow every later request of the same source too.
   */
  labels: object({ titleKey: string(), approveKey: string(), rejectKey: string(), reviseKey: optional(string()), feedbackKey: optional(string()), alwaysKey: optional(string()) }),
  /** What the field for changes starts with, for example a problem that a check found. */
  draft: optional(string()),
  /**
   * The parts that the owner can keep or leave out, for example one memory entry. The rows of a unit are kept or left
   * out together.
   */
  units: array(object({ rows: array(rowSchema) })),
})

export type ApprovalRow = InferOutput<typeof rowSchema>

/**
 * What an approval card shows. The tool that asks builds it. The card knows nothing about the kinds of change, so any
 * tool can ask the owner through it.
 */
export type ApprovalRequest = InferOutput<typeof requestSchema>

const decisionSchema = object({ approved: boolean(), items: optional(array(number())), feedback: optional(string()), always: optional(boolean()) })

/**
 * What the owner decided. `items` holds the indexes of the units that the owner kept. Without it, the owner kept all.
 * `feedback` holds the changes that the owner asked for instead of a yes or a no. The change does not happen. `always`
 * comes with a yes that holds for later requests too.
 */
export type ApprovalDecision = InferOutput<typeof decisionSchema>

/**
 * What a call that asks for approval returns. The model reads it as JSON, and the card reads the decision from it.
 * - `approved`: the owner allowed the change, and the tool made it.
 * - `rejected`: the owner said no. Nothing changed.
 * - `changes`: the owner asked for changes in `note`. Nothing changed. The model asks again with the changes.
 * - `stopped`: the run stopped before the owner decided. Nothing changed.
 * - `problems`: the request does not fit. The owner sees nothing. The model fixes the request and asks again.
 */
const resultSchema = union([
  object({
    status: picklist(['approved', 'rejected', 'changes', 'stopped']),
    note: string(),
    /** Missing for `stopped`. */
    decision: optional(decisionSchema),
    /** The request as the owner saw it, so the card shows it later too. */
    request: requestSchema,
    /** The batch of the call. See `ApprovalState`. */
    batch: string(),
  }),
  object({ status: literal('problems'), problems: array(string()) }),
])

const recordedResultSchema = union([pipe(string(), parseJson(), resultSchema), resultSchema])

export type ApprovalOutcome = InferOutput<typeof resultSchema>

/** The outcome of a finished call. Undefined while the call runs, or for a result that is not one. */
export function approvalOutcomeOf(result: unknown): ApprovalOutcome | undefined {
  const parsed = safeParse(recordedResultSchema, result)
  return parsed.success ? parsed.output : undefined
}

/** The result of a call whose request does not fit. */
export function approvalProblems(problems: string[]) {
  return JSON.stringify({ status: 'problems', problems })
}

/** The indexes of the units that the owner kept, or none when the owner said no or did not decide. */
export function keptUnits(decision: ApprovalDecision | undefined, units: number): number[] {
  if (!decision?.approved)
    return []
  const all = Array.from({ length: units }, (_, index) => index)
  return decision.items ? all.filter(index => decision.items!.includes(index)) : all
}

/**
 * The state of a call that asks the owner, as far as this window knows.
 * - `waiting`: the call waits for the owner.
 * - `settled`: the owner decided, or the run stopped (`decision` is undefined). The result of the call comes later,
 *   because the run writes the results of one step together.
 *
 * `batch` groups the calls that wait at the same time, such as the calls of one model step. A batch closes when one of
 * its calls settles, so a call of a later step starts a new batch and a new card.
 */
export type ApprovalState
  = | { status: 'waiting', request: ApprovalRequest, batch: string }
    | { status: 'settled', request: ApprovalRequest, batch: string, decision?: ApprovalDecision }

/**
 * The calls that ask the owner, by tool call id.
 *
 * A call waits in the window that runs it. The card can show in another window, for example the floating chat. The
 * windows tell each other the requests and the decisions over a broadcast channel.
 */
export const approvalStates = shallowReactive(new Map<string, ApprovalState>())

/** The state of a call, sent by the window that runs it. */
export const approvalStateEvent = defineEventa<{ id: string, state: ApprovalState }>('eventa:approvals:state')
/**
 * A window asks for the state of a call, for a card that shows after the call started. The window that runs the call
 * answers with a state event. It is no invoke: every window hears the ask, and only the window that runs the call has
 * an answer, also none when no window runs it anymore.
 */
export const approvalAskEvent = defineEventa<{ id: string }>('eventa:approvals:ask')
/**
 * The owner decided on a card, in any window. `kind` is the question that the card showed. A call can ask a second one, and
 * a decision on the first does not answer it.
 */
export const approvalDecideEvent = defineEventa<{ id: string, kind: string, decision: ApprovalDecision }>('eventa:approvals:decide')
/** The result of a call reached the message, so the windows drop its state. */
export const approvalForgetEvent = defineEventa<{ id: string }>('eventa:approvals:forget')

const resolvers = new Map<string, (decision: ApprovalDecision | undefined) => void>()
/** The calls that this window runs. Only this window answers when another window asks for their state. */
const ownCalls = new Set<string>()
/**
 * The calls that only a card in this window shows and decides. Their states and decisions never use the channel, so
 * another page of the app origin cannot read them, replace them, or decide them.
 */
const localCalls = new Set<string>()
/** The calls that a card in this window shows from their state, because their results have not arrived yet. */
const held = new Set<string>()
/** The batch that new calls join. It closes when one of its calls settles. */
let openBatch: string | undefined

function drop(id: string) {
  approvalStates.delete(id)
  ownCalls.delete(id)
}

// Every window of the app shares the calls that wait. An event also reaches the window that emits it, so each handler
// can run twice without harm. The channel exists only where the runtime has `BroadcastChannel`.
const context = typeof BroadcastChannel === 'undefined'
  ? undefined
  : createBroadcastChannelContext(new BroadcastChannel('airi:approvals')).context

context?.on(approvalStateEvent, ({ body }) => {
  if (body && !localCalls.has(body.id))
    approvalStates.set(body.id, body.state)
})
context?.on(approvalAskEvent, ({ body }) => {
  const state = body && ownCalls.has(body.id) && !localCalls.has(body.id) ? approvalStates.get(body.id) : undefined
  if (body && state)
    void context.emit(approvalStateEvent, { id: body.id, state })
})
context?.on(approvalDecideEvent, ({ body }) => {
  if (body && !localCalls.has(body.id) && approvalStates.get(body.id)?.request.kind === body.kind)
    resolvers.get(body.id)?.(body.decision)
})
context?.on(approvalForgetEvent, ({ body }) => {
  // A card here that still shows the call from its state drops the state itself when the result arrives here.
  if (body && !held.has(body.id) && !localCalls.has(body.id))
    drop(body.id)
})

function sendState(id: string, state: ApprovalState) {
  if (!localCalls.has(id))
    void context?.emit(approvalStateEvent, { id, state })
}

/**
 * Shows the request on the approval card of the call, and waits for the owner's decision. Resolves undefined when the run
 * stops first.
 *
 * Use when:
 * - A tool can change something only after the owner allows it. Check the request first, and return
 *   `approvalProblems` for one that does not fit, so the owner sees only requests that can run.
 * - Make the change after this resolves, then return `approvalSettled`. The model reads the decision and goes on.
 *
 * `alone` gives the call a card of its own, for a call that asks more than once or settles without the owner. Calls that
 * share a card get one decision together. A local call is always alone.
 *
 * The tool name must also be in the approval tools of the chat, so the call shows as a card. See `approval-tools.ts`.
 */
export function requestApproval(id: string, request: ApprovalRequest, signal?: AbortSignal, { alone = localCalls.has(id) }: { alone?: boolean } = {}): Promise<ApprovalDecision | undefined> {
  const batch = alone ? id : openBatch ?? id
  if (!alone)
    openBatch = batch
  return new Promise((resolve) => {
    const settle = (decision: ApprovalDecision | undefined) => {
      // A call can ask a second question, and the end of the first one leaves it open.
      if (resolvers.get(id) !== settle)
        return
      resolvers.delete(id)
      if (openBatch === batch)
        openBatch = undefined
      // The request can hold more than at the start (see `amendApproval`).
      const state: ApprovalState = { status: 'settled', request: approvalStates.get(id)?.request ?? request, batch, decision }
      approvalStates.set(id, state)
      sendState(id, state)
      resolve(decision)
    }
    resolvers.set(id, settle)
    ownCalls.add(id)
    const state: ApprovalState = { status: 'waiting', request, batch }
    approvalStates.set(id, state)
    sendState(id, state)
    if (signal?.aborted)
      settle(undefined)
    else
      signal?.addEventListener('abort', () => settle(undefined), { once: true })
  })
}

/** Changes what the card of a waiting call shows, for example after a check that ran meanwhile. */
export function amendApproval(id: string, request: ApprovalRequest) {
  const state = approvalStates.get(id)
  if (state?.status !== 'waiting')
    return
  const amended: ApprovalState = { ...state, request }
  approvalStates.set(id, amended)
  sendState(id, amended)
}

/**
 * The result of a decided or stopped call: a note that tells the model what happened, and the request and the batch as
 * the owner saw them, for the card.
 *
 * @param id - The id of the call, after `requestApproval` resolved.
 * @param decision - The decision of the owner, or undefined when the run stopped.
 * @param done - What the tool made, for an approved call.
 * @param stopped - What the model reads when the run stopped first.
 * @param changes - What the model reads when the owner asked for changes. By default, it asks again with the whole request.
 */
export function approvalSettled(
  id: string,
  decision: ApprovalDecision | undefined,
  done: string,
  stopped = 'The run stopped before the owner decided. Nothing changed.',
  changes = (feedback: string) => `The owner asked for changes before deciding. Nothing changed. Ask again with the whole request: keep every part that the owner did not ask to change, and change only this:\n${feedback}`,
) {
  const state = approvalStates.get(id)
  if (!state)
    throw new Error(`No approval request for the call "${id}".`)
  const { request, batch } = state
  if (!decision)
    return JSON.stringify({ status: 'stopped', note: stopped, request, batch })
  if (decision.approved)
    return JSON.stringify({ status: 'approved', note: `The owner approved. ${done}`, decision, request, batch })
  if (decision.feedback)
    return JSON.stringify({ status: 'changes', note: changes(decision.feedback), decision, request, batch })
  return JSON.stringify({ status: 'rejected', note: 'The owner said no. Nothing changed. Do not ask again unless the owner asks.', decision, request, batch })
}

/**
 * Shows the request on a card in this window only, and waits for a decision on that card. No other window hears of the
 * request, and a decision from another window does not end the wait.
 *
 * Use when:
 * - Another owner of the change, such as the Desktop Host, sends the request to each window itself and takes the
 *   decision from the window that the owner used. Any page of the app origin can use the shared channel, also a
 *   plugin frame, so a decision on the channel cannot authorize the change.
 */
export function requestLocalApproval(id: string, request: ApprovalRequest): Promise<ApprovalDecision | undefined> {
  localCalls.add(id)
  return requestApproval(id, request)
}

/** Sends the owner's decision to the call, in whichever window it waits. A local call gets it only in this window. */
export function decideApproval(id: string, decision: ApprovalDecision) {
  const kind = approvalStates.get(id)?.request.kind
  resolvers.get(id)?.(decision)
  if (!localCalls.has(id) && kind !== undefined)
    void context?.emit(approvalDecideEvent, { id, kind, decision })
}

/**
 * Sets the outcome of a call, also after the owner decided. `undefined` shows that the change did not happen. The
 * outcome reaches every window, except for a local call.
 *
 * Use when:
 * - Another owner of the change, such as the Desktop Host, reports what happened. A decision can arrive after its
 *   action expired, and the card then shows the outcome of the Host.
 */
export function settleApproval(id: string, decision: ApprovalDecision | undefined) {
  const settle = resolvers.get(id)
  if (settle) {
    settle(decision)
    return
  }
  const state = approvalStates.get(id)
  if (!state)
    return
  const settled: ApprovalState = { status: 'settled', request: state.request, batch: state.batch, decision }
  approvalStates.set(id, settled)
  sendState(id, settled)
}

/** Asks the window that runs a call for its state, for a card that shows after the call started. */
export function askApproval(id: string) {
  void context?.emit(approvalAskEvent, { id })
}

/** Marks a call that a card in this window shows from its state, so another window cannot drop its state here. */
export function holdApproval(id: string, holding: boolean) {
  if (holding)
    held.add(id)
  else
    held.delete(id)
}

/**
 * Drops the state of a call whose result reached the message, so the states do not grow with the session. Every window
 * drops it, except a window that still shows the call from its state. That window drops it when the result arrives.
 */
export function forgetApproval(id: string) {
  held.delete(id)
  drop(id)
  void context?.emit(approvalForgetEvent, { id })
}
