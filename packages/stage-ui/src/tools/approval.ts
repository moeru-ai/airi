import type { GenericSchema, InferOutput } from 'valibot'

import { array, boolean, lazy, literal, nullish, number, object, optional, parseJson, picklist, pipe, record, safeParse, string, union } from 'valibot'
import { shallowReactive } from 'vue'

/**
 * A text of an approval card, as an i18n key and its params. The card translates it, so a card in the history follows
 * the locale. A param is a plain value, another text, a date, or a list of words.
 */
export interface ApprovalText {
  /** A full i18n key, written out, so `pnpm i18n:check` finds it. */
  textKey: string
  params?: Record<string, ApprovalParam>
}

export type ApprovalParam = string | number | ApprovalText | { date: string | number } | { list: string[] }

const textSchema: GenericSchema<ApprovalText> = object({
  textKey: string(),
  params: optional(record(string(), union([
    string(),
    number(),
    object({ date: union([string(), number()]) }),
    object({ list: array(string()) }),
    lazy(() => textSchema),
  ]))),
})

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
  /** Small lines under the main line. */
  details: optional(array(union([string(), textSchema]))),
  /** The row is the content of its unit, such as the steps of a recipe. It shows on a light fill. */
  inset: optional(boolean()),
})

const requestSchema = object({
  /** What kind of change the request asks for, such as `memory-share`. Calls of one kind in one batch share one card. */
  kind: string(),
  /** The i18n keys of the head and the buttons. Each key takes `count`, the number of units on the card. */
  labels: object({ titleKey: string(), approveKey: string(), rejectKey: string() }),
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

const decisionSchema = object({ approved: boolean(), items: optional(array(number())) })

/** What the owner decided. `items` holds the indexes of the units that the owner kept. Without it, the owner kept all. */
export type ApprovalDecision = InferOutput<typeof decisionSchema>

/**
 * What a call that asks for approval returns. The model reads it as JSON, and the card reads the decision from it.
 * - `approved`: the owner allowed the change, and the tool made it.
 * - `rejected`: the owner said no. Nothing changed.
 * - `stopped`: the run stopped before the owner decided. Nothing changed.
 * - `problems`: the request does not fit. The owner sees nothing. The model fixes the request and asks again.
 */
const resultSchema = union([
  object({
    status: picklist(['approved', 'rejected', 'stopped']),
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

const messageSchema = union([
  object({ type: literal('state'), id: string(), status: picklist(['waiting', 'settled']), request: requestSchema, batch: string(), decision: nullish(decisionSchema) }),
  object({ type: literal('ask'), id: string() }),
  object({ type: literal('decide'), id: string(), decision: decisionSchema }),
  object({ type: literal('forget'), id: string() }),
])

type ApprovalMessage = InferOutput<typeof messageSchema>

const resolvers = new Map<string, (decision: ApprovalDecision | undefined) => void>()
/** The calls that this window runs. Only this window answers when another window asks for their state. */
const ownCalls = new Set<string>()
/** The calls that a card in this window shows from their state, because their results have not arrived yet. */
const held = new Set<string>()
/** The batch that new calls join. It closes when one of its calls settles. */
let openBatch: string | undefined
const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('airi:approvals')

function post(message: ApprovalMessage) {
  channel?.postMessage(message)
}

function postState(id: string, state: ApprovalState) {
  post({ type: 'state', id, status: state.status, request: state.request, batch: state.batch, decision: state.status === 'settled' ? state.decision ?? null : null })
}

function drop(id: string) {
  approvalStates.delete(id)
  ownCalls.delete(id)
}

channel?.addEventListener('message', (event: MessageEvent) => {
  const parsed = safeParse(messageSchema, event.data)
  if (!parsed.success)
    return
  const message = parsed.output
  if (message.type === 'state') {
    approvalStates.set(message.id, message.status === 'waiting'
      ? { status: 'waiting', request: message.request, batch: message.batch }
      : { status: 'settled', request: message.request, batch: message.batch, decision: message.decision ?? undefined })
  }
  else if (message.type === 'ask') {
    const state = ownCalls.has(message.id) ? approvalStates.get(message.id) : undefined
    if (state)
      postState(message.id, state)
  }
  else if (message.type === 'decide') {
    resolvers.get(message.id)?.(message.decision)
  }
  else if (!held.has(message.id)) {
    // A card here that still shows the call from its state drops the state itself when the result arrives here.
    drop(message.id)
  }
})

/**
 * Shows the request on the approval card of the call, and waits for the owner's decision. Resolves undefined when the run
 * stops first.
 *
 * Use when:
 * - A tool can change something only after the owner allows it. Check the request first, and return
 *   `approvalProblems` for one that does not fit, so the owner sees only requests that can run.
 * - Make the change after this resolves, then return `approvalSettled`. The model reads the decision and goes on.
 *
 * The tool name must also be in the approval tools of the chat, so the call shows as a card. See `approval-tools.ts`.
 */
export function requestApproval(id: string, request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision | undefined> {
  const batch = openBatch ?? id
  openBatch = batch
  return new Promise((resolve) => {
    const settle = (decision: ApprovalDecision | undefined) => {
      if (!resolvers.has(id))
        return
      resolvers.delete(id)
      if (openBatch === batch)
        openBatch = undefined
      const state: ApprovalState = { status: 'settled', request, batch, decision }
      approvalStates.set(id, state)
      postState(id, state)
      resolve(decision)
    }
    resolvers.set(id, settle)
    ownCalls.add(id)
    const state: ApprovalState = { status: 'waiting', request, batch }
    approvalStates.set(id, state)
    postState(id, state)
    if (signal?.aborted)
      settle(undefined)
    else
      signal?.addEventListener('abort', () => settle(undefined), { once: true })
  })
}

/**
 * The result of a decided or stopped call: a note that tells the model what happened, and the request and the batch as
 * the owner saw them, for the card.
 *
 * @param id - The id of the call, after `requestApproval` resolved.
 * @param decision - The decision of the owner, or undefined when the run stopped.
 * @param done - What the tool made, for an approved call.
 * @param stopped - What the model reads when the run stopped first.
 */
export function approvalSettled(id: string, decision: ApprovalDecision | undefined, done: string, stopped = 'The run stopped before the owner decided. Nothing changed.') {
  const state = approvalStates.get(id)
  if (!state)
    throw new Error(`No approval request for the call "${id}".`)
  const { request, batch } = state
  if (!decision)
    return JSON.stringify({ status: 'stopped', note: stopped, request, batch })
  return JSON.stringify(decision.approved
    ? { status: 'approved', note: `The owner approved. ${done}`, decision, request, batch }
    : { status: 'rejected', note: 'The owner said no. Nothing changed. Do not ask again unless the owner asks.', decision, request, batch })
}

/** Sends the owner's decision to the call, in whichever window it waits. */
export function decideApproval(id: string, decision: ApprovalDecision) {
  resolvers.get(id)?.(decision)
  post({ type: 'decide', id, decision })
}

/** Asks the window that runs a call for its state, for a card that shows after the call started. */
export function askApproval(id: string) {
  post({ type: 'ask', id })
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
  post({ type: 'forget', id })
}
