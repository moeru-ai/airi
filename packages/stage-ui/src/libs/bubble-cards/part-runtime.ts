import type { Emotion } from '../../constants/emotions'
import type { ChatHistoryItem, ChatSlicesPart } from '../../types/chat'
import type { CardBudget, CardCall, CardCapabilityUse, CardFreshStep, CardHeldKind, CardQuestion, CardSource, CardTimer, CardTimersChange, CardUse } from './card-ledger'
import type { CardAction, CardEffects, CardEvent, CardFetchRequest, CardRunEffect, CardRunning, CardScript } from './script'

import { errorMessageFrom } from '@moeru/std'
import { millisecondsInMinute } from 'date-fns/constants'
import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'

import { waitWithSignal } from '../../utils/wait-with-signal'
import { sourceOf } from './card-ledger'
import { effectsOf, wakeTimeOf } from './script'

/**
 * Where an event comes from. The origin decides which effects of the event apply:
 * - `hand`: a press, the end of a drag or a pinch, a field, or a file that the owner picked. Every effect applies.
 * - `answer`: the answer of an ask or the response of a fetch. Every effect applies, except `send`, `open`, and `save`.
 * - `wake`: a timer of the card fires. The same effects as an answer apply.
 * - `model`: an event from the model in a turn, for the owner. The effects of a press apply. Its ask and its report go
 *   back to the model in the result, because the model is in the turn. Its fetch uses the call that the part makes
 *   without a press, at most once a minute. An event that sends, opens, or saves changes nothing, and the result asks
 *   the owner to press it on the card, because these effects need the hand of the owner.
 */
export type CardEventOrigin = 'hand' | 'answer' | 'wake' | 'model'

/** A use that waits for the owner, as its question shows it. */
export interface CardHeldUse {
  /** Which question it is. An answer names it, so two windows that answer one question decide it once. */
  id: string
  kind: CardUse['kind']
  /** The purpose that the recipe gave when the card asked. The use runs only while the recipe still gives it. */
  purpose: string
  /** The timer that comes again and waits, so the question says when it comes: the words of the card, or its next time. */
  timer?: { at: number, every?: string }
  /** What the steps with new code do, for the question whether a run worked. */
  steps?: string[]
}

/** The question that a part shows for a use that waits in the ledger. */
export function heldUseOf(question: CardQuestion): CardHeldUse {
  const { use } = question
  const timer = use.kind === 'timers' ? { at: use.next.timer.at, ...(use.next.timer.every ? { every: use.next.timer.every } : {}) } : undefined
  return { id: question.id, kind: use.kind, purpose: question.purpose, ...(timer ? { timer } : {}), ...(use.kind === 'check' ? { steps: use.steps.map(step => step.does) } : {}) }
}

/** Whether a recipe can use a capability: it did not declare it, the owner allows each use, or the owner allows it always. */
export type CardCapability = 'missing' | 'ask' | 'allowed'

/** The part as the runtime reads it. */
export interface CardPartView {
  data: unknown
  /** Undefined before the first event. */
  state?: unknown
  text: string
  /** The version of the state and the text. See `ChatSlicesPart.rev`. */
  rev?: string
}

/**
 * Why a use did not run, or why a script stopped. `owner`: the owner said no, or stopped the script. `missing`: the
 * recipe did not declare the capability, or the place runs no script, for example a preview. `limit`: the card used its
 * calls. `replaced`: the code or the purpose of the recipe changed while it waited for the owner, or a quit cut it off.
 * `missed`: the event came for a missed time, which makes no call. `request`: the host does not send a fetch in that
 * shape, for example with the method `PUT`. `unknown`: nobody knows how a call of the script ended, so it goes no further.
 */
export type CardRefusal = 'owner' | 'missing' | 'limit' | 'replaced' | 'missed' | 'request' | 'unknown'

/** A change of the part: its state and its text, and the change of its timers (see `CardTimersChange`). */
export interface CardPartChange extends CardTimersChange {
  state?: unknown
  text?: string
  /** The version of the part that the event read. The chat takes the state and the text only on that version. */
  version?: string
  /** The uses that wait for the owner. The ledger keeps each as a question in the same write as the change. */
  holds?: CardHeld[]
  /** The calls that run at once. The ledger keeps the work of each in the same write, and the host names the works. */
  calls?: CardCallStart[]
  /**
   * The value that the event keeps in the storage of the recipe, with the version that the module declares. It lands
   * in the same write as the rest of the change, so the end of a part and its result land together.
   */
  store?: { value: unknown, version: number }
}

/** A call that an event starts: an ask of the model, a fetch, or a script, whose end comes back to the card as `event`. */
export interface CardCallStart {
  operation: 'ask' | 'fetch' | 'run'
  event: string
  from?: CardSource
}

/**
 * What the host did with a change. `stopped` names the other members of the chains that a stop removed, whose card hears
 * their stop. `works` names the work of each call of the change, in order, and is empty when the work of the event left
 * the ledger first. `timers` says whether a timer of the part was set or removed. `waits` names the uses whose questions
 * the change wrote for the owner. `problem` says why the change did not apply, for example timers that did not start,
 * and then the host keeps nothing. Undefined means that the part is gone or that another context runs the cards now.
 */
export type CardApplied = { stopped: string[], works: string[], timers?: boolean, waits?: Array<{ kind: CardUse['kind'], name: string }> } | { problem: string } | undefined

/** A use that waits for the owner, as the runtime gives it to its host. The host keeps it with what the question shows. */
export interface CardHeld {
  /** The event that the answer of the use comes back as, which is the name of the timer for `timers`. */
  event: string
  from?: CardSource
  use: CardUse
  /** The work of the script that asks. */
  run?: string
}

/** What a step on the storage of a recipe gives back, and the new value to keep, if it changed the storage. */
export interface StoredStep<T> {
  result: T
  store?: { value: unknown }
}

/** How the storage step of an event ended: the event runs on with its effects, or it ends here. */
type RunStep = CommittedEvent | { handedOver: true } | { problem: string } | { press: ('send' | 'open' | 'save')[] }

/** An event whose change the host applied, with what runs after the storage step: its calls, refusals, and effects. */
interface CommittedEvent {
  effects: CardEffects
  applied: Exclude<CardApplied, { problem: string } | undefined>
  change: CardPartChange
  starts: CallStart[]
  refusals: Array<() => Promise<unknown>>
  update: CardEffects['update']
  text: string
  /** Whether the event changed what the host keeps of the card: its state, its text, its storage, its timers, or its end. */
  changed: boolean
  stops: string[]
  report: string | undefined
  listed: ReturnType<CardScript['explainActions']> | undefined
  missed: boolean
  toModel: boolean
}

/** What the runtime of a part reaches outside it. The chat and a preview each give their own. */
export interface CardPartHost {
  /** The script of the part. Undefined when its card is gone, for example after the recipe was turned off. */
  script: () => Promise<{ script: CardScript, card?: string } | undefined>
  /**
   * Loads what `read` needs, for example the messages of a session that no window opened since the start, and the state
   * that the ledger keeps for the part. It gives the reason when the part cannot run its event now.
   */
  load?: () => Promise<string | void>
  /** The part now. Undefined when the part takes no more events: it ended, its chat is archived, or it is gone. */
  read: () => CardPartView | undefined
  /** The part takes no more events, for example after its chat was archived. The owner of the runtime drops it. */
  forget?: () => void
  /**
   * Applies a change of the part: it writes the state and the text, and keeps the timers in the ledger. `work` names the
   * work that the event comes from, whose timers apply only while the work is in the ledger. See `CardApplied`.
   */
  apply: (change: CardPartChange, work: string | undefined) => Promise<CardApplied>
  capability: (kind: CardHeldKind | 'files' | 'tools') => CardCapability
  /** The purpose that the recipe gives for a capability now. */
  purpose: (kind: CardHeldKind) => string
  /**
   * Runs `use` with the storage of the recipe as `script` reads it, or `null` for a module that declares none. The parts
   * of a recipe share its storage, so no other event of the recipe reads it until `use` resolves. The change of the
   * event carries the new value (see `CardPartChange.store`), and `store` in the step says that the storage changed.
   */
  withStored: <T>(script: CardScript, use: (stored: unknown) => Promise<StoredStep<T>>) => Promise<T>
  /**
   * The owner allows the capability always, in the answer to a question that showed `purpose`. False when the recipe
   * declares another purpose now, which the owner did not see.
   */
  allowAlways: (kind: CardHeldKind, purpose: string) => Promise<boolean>
  /** Ends the work of a call after its answer ran. */
  end: (work: string) => Promise<void>
  /** Takes one call from a budget in the ledger. False when the budget does not allow it any more. */
  take: (budget: string, call: CardCall) => Promise<boolean>
  ask: (prompt: string, text: string, signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>
  fetch: (request: CardFetchRequest, signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>
  report: (text: string) => void
  /**
   * Runs a script of the module until it ends or `signal` stops it. `help` answers the helpers that reach the part, the
   * model, and the network, and the host answers the others. A host that runs no script, for example a preview, leaves it
   * out, and the card gets the refusal `missing`.
   */
  runScript?: (run: CardScriptRun, help: CardScriptHelp, signal: AbortSignal) => Promise<CardScriptEnd>
  /** The owner said whether the run of a script worked. `words` is what the owner wrote with a no. */
  checked?: (check: Extract<CardUse, { kind: 'check' }>, works: boolean, words?: string) => Promise<void>
  /** The scripts of the part that run now changed. */
  runsChanged?: (running: CardRunning) => void
  /** The code of the card failed. The character gets the problem, so it can finish the work or repair the code. */
  failed?: (problem: string, unknown?: boolean) => void
  /** Shows an emotion on the character beside the chat, and says the line of an answer with its voice. */
  act: (act: { emotion?: Emotion, line?: string }) => void
  /**
   * Runs an event of the part in the context that runs the cards now. A released runtime hands on each event that has
   * not started, for example the answer of an ask that was on its way. Only the chat gives it.
   */
  forward?: (event: CardEvent, origin: Exclude<CardEventOrigin, 'wake'>, options: CardDispatchOptions) => Promise<CardDispatchResult>
}

/** A script that starts, with the part as it starts. */
export interface CardScriptRun {
  name: string
  value: unknown
  part: CardPartView
  /** The storage of the recipe, or `null` for a module that declares none. */
  stored: unknown
  /** The work of the script in the ledger. */
  work: string
}

/**
 * How a script ended. `fresh` holds the steps whose new code ran in it. `known` says that the character knows the error
 * already, for example because it said that a step cannot be done.
 */
export type CardScriptEnd = ({ value?: unknown } | { error: string }) & { fresh?: CardFreshStep[], known?: boolean }

/** Answers a helper that a script calls. An error that it throws is thrown in the script. */
export type CardScriptHelp = (helper: string, args: unknown[]) => Promise<unknown>

/** The effects that the view of the part runs, because they need the hand of the owner in that view. */
export interface CardHandEffects {
  send?: string
  open?: { name: string, accept?: string }
  save?: { fileName?: string, text: string, type?: string, name?: string }
  /**
   * What the press left for the event of a saved file, which the view sends after the owner saves it. The event spends
   * it, so a file adds no press.
   */
  receipt?: Pick<CardDispatchOptions, 'allows' | 'budget'>
}

/**
 * What an event of the model gives back to the model in place of doing it. The model is in its turn: it answers an ask
 * with the event `ask.name`, reads a report, and asks the owner to press for `press`.
 */
export interface CardModelEffects {
  ask?: { prompt: string, name: string }
  report?: string
  /** The effects that need a press of the owner. The event changed nothing, so the owner presses it on the card. */
  press?: Array<'send' | 'open' | 'save'>
  /**
   * The uses of the event that wait for the owner, by capability and event, for example a timer that repeats. Each one
   * runs only after the owner approves it on the card.
   */
  waits?: Array<{ kind: CardUse['kind'], name: string }>
}

/**
 * How one event runs.
 * - `base`: the state that a drag draws now, so the event reads the state under the hand.
 * - `allows`: the calls that a press allows, for a press that no ledger keeps yet. The event takes its calls from it.
 * - `budget`: the budget in the ledger that the event spends: the budget of the timer or of the call that it follows.
 * - `quiet`: the event brings a refusal or a stop, so it makes no call and shows no emotion.
 * - `endsTimer`: the event brings the refusal or the stop of a timer, so it sets no timer. A timer that the owner refused
 *   or stopped does not come back, also when the card reads the event as the time of the timer. The refusal of an ask or
 *   a fetch can set a timer, for example to try again later.
 * - `line`: the line of the answer of an ask, which the character says with the emotion of the event.
 * - `afterReply`: an event of the model that waited for the end of its reply. No model reads its result, so its ask and
 *   its report go out as the calls of an answer do.
 * - `fromTimer`: the event follows from a timer: the event of the timer, and its answers and refusals.
 * - `work`: the work in the ledger that the event comes from: the fire of a timer, or a call that it answers.
 */
export interface CardDispatchOptions {
  base?: { state: unknown, text: string }
  allows?: CardCall[]
  budget?: string
  quiet?: true
  endsTimer?: true
  line?: string
  afterReply?: true
  fromTimer?: CardSource
  work?: string
}

/**
 * The event of a timer and how it runs, as the chat and a preview fire it. A missed time carries `missed` and spends no
 * budget of the press before it. `work` is the fire of the timer in the ledger.
 */
export function timerEvent(name: string, timer: CardTimer, missed: boolean, work?: string): { event: CardEvent, options: CardDispatchOptions } {
  return {
    event: { name, value: timer.value, ...(missed ? { missed: timer.at } : {}) },
    options: {
      ...(!missed && timer.budget ? { budget: timer.budget } : {}),
      fromTimer: sourceOf(name, timer),
      ...(work ? { work } : {}),
    },
  }
}

/** What an event did. */
export type CardDispatchResult
  = | { status: 'done', changed: boolean, text: string, hand?: CardHandEffects, model?: CardModelEffects, actions?: CardAction[] }
    | { status: 'problem', problem: string }

/**
 * Whether a stored part takes events on this device: its card did not end it, and the ledger `runner` of this device
 * runs it. A part that sync brought from another device takes no events here. The view of the part, the card event
 * tool, and the runtime read it, so the three agree.
 */
export function partTakesEvents(part: ChatSlicesPart, runner: string | undefined) {
  if (part.ended)
    return false
  // NOTICE:
  // A part from before `runner` counts as a part of this device, where it was made.
  // Root cause: parts named no runner before sync carried their slices (`libs/chat-sync/sync-projection.ts`).
  // Removal condition: one release after parts record `runner`. Then a part without it takes no events.
  return part.runner === undefined || part.runner === runner
}

/**
 * The part that `partId` names in a stored reply, while it takes events (see `partTakesEvents`). Two parts of one kind
 * live side by side, for example two reminders, so each event names its part.
 */
export function livePartOf(messages: readonly ChatHistoryItem[], messageId: string, partId: string, runner: string | undefined): ChatSlicesPart | undefined {
  const message = messages.find(entry => entry.id === messageId)
  if (message?.role !== 'assistant' || !message.slices)
    return undefined
  const part = message.slices.find(slice => slice.type === 'part' && slice.id === partId)
  return part?.type === 'part' && partTakesEvents(part, runner) ? part : undefined
}

/**
 * The line that the character says with its voice in an answer to a card: the `line` field of an answer in JSON. A
 * card asks for this field when it wants the character to speak, so the voice reads no other field.
 *
 * @example
 * lineOf({ index: 112, line: 'Your move.' })
 * // => 'Your move.'
 */
function lineOf(answer: unknown) {
  const line = typeof answer === 'object' && answer !== null ? (answer as { line?: unknown }).line : undefined
  return typeof line === 'string' && line.trim() ? line : undefined
}

/** The request of a script in the shape of a card fetch, under the rules of the `fetch` of an event. */
function readFetch(request: unknown): CardFetchRequest {
  const read = effectsOf({ fetch: { ...request as object | null, name: 'answer' } })?.fetch
  if (!read)
    throw new Error('A fetch needs a `url`.')
  if (read.refused)
    throw new Error(read.refused)
  return read
}

/** What an event returns that runs where the cards run no more. The context that runs them now runs the event. */
const HANDED_OVER: CardDispatchResult = { status: 'problem', problem: 'The card went to another context, which runs this event.' }

/** Each press of the owner allows one of each call in the events that follow from it. */
const PRESS_ALLOWS: readonly CardCall[] = ['ask', 'fetch', 'report']

/**
 * A part calls without a press at most once in this time for each kind of call, for example a fetch on an hourly wake
 * or a report at the end of a timer that the model started. A card that loops costs at most one model call and one
 * request a minute.
 */
const FREE_CALL_INTERVAL_MS = millisecondsInMinute

/** The budget that an event spends: one in the ledger, or the calls of a press that no ledger keeps yet. */
type Spend = { id: string } | { local: CardCall[] }

/** The request of a call to the model or the network. */
type CallRequest = (signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>

/** Starts a call on the work that the ledger keeps for it, once the change of its event applied. */
type CallStart = (work: string) => void

/** A script of the part that runs. */
interface ActiveRun {
  name: string
  work: string
  controller: AbortController
  /** The refusal that the card gets for a stop from outside it. A script that the card stopped sends no event. */
  refusal?: CardRefusal
  /** The uses that wait for a yes of the owner, by the event of their question. */
  allows: Map<string, () => void>
}

/**
 * Runs the events of one part through its card script and applies their effects. One runtime lives for each part that
 * takes events, in the place that owns the part: the chat for a part in the chat, and the preview for a part in
 * Settings. A view only draws the part and sends the events of the hand.
 *
 * The runtime keeps no timer, no question, and no budget. It gives the change of each event to its host as one write:
 * the state, the timers, the questions for the owner, and the work of the calls. The host keeps them in its ledger (see
 * `card-ledger.ts`) with the work of the part, or keeps none of them, and the runtime runs what the owner allows.
 *
 * A press of the owner allows one ask, one fetch, and one report in the events that follow from it, its answers and
 * its wakes. The events of one press share one budget: each event takes its calls before its timer and its answers
 * get what is left, and the ledger keeps what is left for them. Without a press, a part makes each kind of call at most
 * once a minute. A call over that comes back to the card as a refusal, and an event that brings a refusal makes no
 * call, so a card never calls in a loop. `dispose` stops the calls on their way.
 *
 * The refusals and the stops that an event brings run after it, with the work of the event, so the timers that they
 * set apply only while that work is in the ledger. An event resolves after them, and its work ends after them.
 */
export class CardPartRuntime {
  private calls = new AbortController()
  /** The part went to another context, which runs its events from then on. */
  private released = false
  /** Events run one at a time, so each one reads the state that the one before it wrote. */
  private queue: Promise<unknown> = Promise.resolve()
  /** When the part last made each kind of call without a press. */
  private freeCalls: Partial<Record<CardCall, number>> = {}
  /** The scripts that run now, by name. */
  private readonly runs = new Map<string, ActiveRun>()

  constructor(private readonly host: CardPartHost) {}

  /** Runs one event, after the events before it, and the refusals and the stops that it brings. {@link CardDispatchOptions} says how. */
  dispatch(event: CardEvent, origin: CardEventOrigin, options: CardDispatchOptions = {}): Promise<CardDispatchResult> {
    const spend: Spend = options.budget ? { id: options.budget } : { local: options.allows ?? (origin === 'hand' ? [...PRESS_ALLOWS] : []) }
    const later: Promise<unknown>[] = []
    const run = this.queue.then(() => this.run(event, origin, spend, options, later))
    this.queue = run.catch(() => {})
    return run.then(async (result) => {
      await Promise.allSettled(later)
      return result
    })
  }

  /**
   * Runs a use that the owner allowed in the answer to a question: the next time of a timer, an ask whose answer comes
   * back as `event`, or a fetch. A next time comes with `repeats` and the purpose that the owner saw. `work` is the work
   * of the answer. A call spends the budget that the question named, which the ledger kept with it.
   */
  private async perform(use: CardCapabilityUse, event: string, from: CardSource | undefined, work?: string) {
    const change: CardPartChange = {}
    const starts: CallStart[] = []
    this.addAllowed(change, starts, use, event, from)
    if (use.kind !== 'timers' && use.budget)
      change.budget = { id: use.budget, allows: [] }
    const applied = await this.host.apply(change, work)
    if (applied && 'works' in applied)
      applied.works.forEach((work, index) => starts[index]?.(work))
  }

  /**
   * Runs the answer of the owner to `question`, which the host took out of its ledger with the work `work` of the use.
   * `current` says whether the recipe still declares the capability with the purpose and the code that the question
   * showed. Otherwise the card gets `replaced`.
   */
  async decide(question: CardQuestion, choice: 'once' | 'always' | 'deny', current: boolean, work?: string, words?: string) {
    if (question.use.kind === 'check') {
      await this.host.checked?.(question.use, choice !== 'deny', words)
      return
    }
    if (question.run) {
      await this.decideForScript(question, choice, current)
      return
    }
    const timers = question.use.kind === 'timers'
    // A refusal of the owner is an answer of the owner, so it runs as a press does, without the work of the question.
    if (choice === 'deny') {
      await this.refuse(question.event, 'owner', question.from, timers)
      return
    }
    if (!current) {
      await this.refuse(question.event, 'replaced', question.from, timers, work)
      return
    }
    if (choice === 'always' && !await this.host.allowAlways(question.use.kind, question.purpose)) {
      await this.refuse(question.event, 'replaced', question.from, timers, work)
      return
    }
    await this.perform(question.use, question.event, question.from, work)
  }

  /**
   * The answer of the owner to a use of a script. The script makes the call itself after a yes, so a stop of the script
   * ends the call too. Without a yes, the script stops, as it does after a no to a call of a tool.
   */
  private async decideForScript({ run: work, event, use, purpose }: CardQuestion, choice: 'once' | 'always' | 'deny', current: boolean) {
    const allowed = choice !== 'deny' && current && use.kind !== 'check' && (choice === 'once' || await this.host.allowAlways(use.kind, purpose))
    if (allowed)
      this.runOn(work)?.allows.get(event)?.()
    else
      this.stopRun(work, choice === 'deny' ? 'owner' : 'replaced')
  }

  private runOn(work: string | undefined) {
    return [...this.runs.values()].find(run => run.work === work)
  }

  /** Whether the script on the work `work` runs here. */
  hasRun(work: string) {
    return this.runOn(work) !== undefined
  }

  /**
   * Sends the card the refusal of a use, as the event that its answer comes back as. A refused timer sets no timer. The
   * refusal runs with the work `work` of the event that made the use, so it sets timers only while that work runs.
   */
  refuse(event: string, reason: CardRefusal, from?: CardSource, timers = false, work?: string) {
    return this.dispatch({ name: event, value: { refused: true, reason } }, 'answer', { quiet: true, ...(from ? { fromTimer: from } : {}), ...(timers ? { endsTimer: true as const } : {}), ...(work ? { work } : {}) })
  }

  /**
   * The part goes to another context, which runs its events from now on. A call on its way goes on, and its answer runs
   * there. A script stops, because its worker lives here, and the card hears that it was cut off.
   */
  release() {
    this.released = true
    this.stopScripts('replaced')
  }

  dispose() {
    this.calls.abort()
    this.calls = new AbortController()
    this.stopScripts()
  }

  /** Stops every script of the part, for example when the recipe takes new code. See {@link stopScript}. */
  stopScripts(refusal?: CardRefusal) {
    for (const name of this.runs.keys())
      this.stopScript(name, refusal)
  }

  /** Stops the script on the work `work`. See {@link stopScript}. */
  stopRun(work: string | undefined, refusal?: CardRefusal) {
    const run = this.runOn(work)
    if (run)
      this.stopScript(run.name, refusal)
  }

  /**
   * Stops the scripts whose work left the ledger, for example with the chain of their timer. A script runs only while the
   * ledger holds its work.
   */
  follow(alive: (work: string) => boolean) {
    for (const run of this.runs.values()) {
      if (!alive(run.work))
        this.stopScript(run.name)
    }
  }

  /** Stops a script. With a refusal, the card gets it as the event `name:done`. */
  stopScript(name: string, refusal?: CardRefusal) {
    const run = this.runs.get(name)
    if (!run)
      return
    run.refusal = refusal
    run.controller.abort(new Error('The script was stopped.'))
    this.endScript(run)
  }

  /** The scripts that run now, as `view` and `on` read them. */
  private running(): CardRunning {
    return Object.fromEntries([...this.runs.keys()].map(name => [name, true as const]))
  }

  /**
   * The start or the stop that the list `runs` of an event leaves for each script. The list applies in its order: a start
   * after a stop runs the script again, and a start of a script that runs changes nothing.
   */
  private planOf(runs: CardEffects['run'] = []) {
    const plan = new Map<string, CardRunEffect>()
    for (const run of runs) {
      const last = plan.get(run.name)
      const runsThen = last ? !('stop' in last) : this.runs.has(run.name)
      if ('stop' in run || run.restart || !runsThen)
        plan.set(run.name, run)
    }
    return [...plan.values()]
  }

  /** The scripts that run once the `plan` of an event applied. */
  private runningAfter(plan: readonly CardRunEffect[]): CardRunning {
    const names = new Set(this.runs.keys())
    for (const run of plan) {
      if ('stop' in run)
        names.delete(run.name)
      else
        names.add(run.name)
    }
    return Object.fromEntries([...names].map(name => [name, true as const]))
  }

  /** Takes a script out of the ones that run. A newer script of the name stays. */
  private endScript(run: ActiveRun) {
    if (this.runs.get(run.name) !== run)
      return
    this.runs.delete(run.name)
    this.host.runsChanged?.(this.running())
  }

  /**
   * Runs a script on its work. Its end comes to the card as the event `name:done`, which spends the budget of the event
   * that started it, as the answer of a call does.
   */
  private async runScript(begins: CardScriptRun, from: CardSource | undefined, budget: string | undefined) {
    const { name, work } = begins
    this.stopScript(name)
    const run: ActiveRun = { name, work, controller: new AbortController(), allows: new Map() }
    this.runs.set(name, run)
    this.host.runsChanged?.(this.running())
    const { signal } = run.controller
    const event = `${name}:done`
    const spend = budget ? { budget } : { allows: [] }
    try {
      const ended = await this.host.runScript!(begins, (helper, args) => this.help(run, helper, args), signal)
        .catch((error: unknown): CardScriptEnd => ({ error: errorMessageFrom(error) ?? 'The script did not run.' }))
      this.endScript(run)
      const stopped = signal.aborted
      // The card has no stop button for a script that ended, so the calls that it did not wait for end with it.
      run.controller.abort(new Error('The script ended.'))
      // A run that the owner stopped counts as one that ended, because a script can go on until then, for example a song.
      if (ended.fresh?.length && (stopped ? run.refusal === 'owner' : !('error' in ended)))
        await this.host.apply({ holds: [{ event: 'check', use: { kind: 'check', script: name, steps: ended.fresh } }] }, undefined)
      if (stopped) {
        if (run.refusal === 'unknown')
          this.host.failed?.(`The script "${name}" stopped.`, true)
        if (run.refusal)
          await this.refuse(event, run.refusal, from, false, work)
        return
      }
      if ('error' in ended && !ended.known && await this.take(budget ? { id: budget } : { local: [] }, 'report'))
        this.host.failed?.(`The script "${name}" stopped with an error: ${ended.error}`)
      await this.dispatch({ name: event, value: 'error' in ended ? { error: ended.error } : ended.value ?? {} }, 'answer', { ...spend, ...(from ? { fromTimer: from } : {}), work })
    }
    catch (error) {
      console.warn('[cards] The end of a script did not run:', error)
    }
    finally {
      await this.host.end(work)
    }
  }

  /** Answers a helper of a script that reaches the part, the model, the network, or a capability. */
  private async help(run: ActiveRun, helper: string, args: unknown[]): Promise<unknown> {
    switch (helper) {
      case 'show':
        return this.show(run, args[0], args[1])
      case 'ask':
        return this.use(run, { kind: 'model', prompt: String(args[0]), text: this.host.read()?.text ?? '' })
      case 'fetch':
        return this.use(run, { kind: 'network', request: readFetch(args[0]) })
      case 'useFiles':
        return this.requireCapability('files')
      case 'useTools':
        return this.requireCapability('tools')
    }
  }

  /**
   * Puts the fields of `patch` into the state of the part, on the state that the event before it left. Without a text, the
   * part keeps its text.
   */
  private show(run: ActiveRun, patch: unknown, text: unknown) {
    const shown = this.queue.then(async () => {
      run.controller.signal.throwIfAborted()
      const unready = await this.host.load?.()
      const part = this.host.read()
      if (unready || !part)
        throw new Error(unready || 'The card takes no more events.')
      // The chat gives the part as reactive objects, and the ledger clones only plain data.
      const state = { ...JSON.parse(JSON.stringify(part.state ?? null)) as object | null, ...patch as object }
      const applied = await this.host.apply({ state, text: typeof text === 'string' ? text : part.text, version: part.rev }, run.work)
      if (!applied || 'problem' in applied)
        throw new Error(applied?.problem ?? 'The card takes no more events.')
      return state
    })
    this.queue = shown.catch(() => {})
    return shown
  }

  /**
   * Runs a use of a script. The owner answers a use that the recipe has to ask for, in the same question as the use of
   * an event. The budgets of a press do not count here: a script makes its calls one after the other, its record shows
   * each one, and the owner can stop it.
   */
  private async use(run: ActiveRun, use: Exclude<CardCapabilityUse, { kind: 'timers' }>): Promise<unknown> {
    const capability = this.requireCapability(use.kind)
    if (capability !== 'allowed')
      await this.askOwner(run, use)
    const answer = await this.requestOf(use)(run.controller.signal)
    if ('error' in answer)
      throw new Error(answer.error)
    const line = use.kind === 'model' ? lineOf(answer.value) : undefined
    if (line)
      this.host.act({ line })
    return answer.value
  }

  /** Whether a script can use a capability at once. A capability that the recipe does not declare throws in the script. */
  private requireCapability(kind: Parameters<CardPartHost['capability']>[0]) {
    const capability = this.host.capability(kind)
    if (capability === 'missing')
      throw new Error(`The recipe does not declare the capability "${kind}" in permissions.`)
    return capability
  }

  private async askOwner(run: ActiveRun, use: CardUse) {
    const event = `${run.name}:${nanoid()}`
    const allowed = Promise.withResolvers<void>()
    run.allows.set(event, allowed.resolve)
    const applied = await this.host.apply({ holds: [{ event, use, run: run.work }] }, run.work)
    if (!applied || 'problem' in applied)
      throw new Error(applied?.problem ?? 'The card takes no more events.')
    await waitWithSignal(allowed.promise, run.controller.signal)
  }

  private async run(event: CardEvent, origin: CardEventOrigin, spend: Spend, options: CardDispatchOptions, later: Promise<unknown>[]): Promise<CardDispatchResult> {
    const { base, line, fromTimer, work } = options
    const quiet = options.quiet ?? false
    const afterReply = options.afterReply ?? false
    // After the release, an event that starts runs in the next context. That context fires again a timer whose event did
    // not finish here, so an event of a timer writes nothing more here, and makes no call, report, or emotion.
    const handedOver = () => origin === 'wake' && this.released
    if (handedOver())
      return HANDED_OVER
    if (this.released && origin !== 'wake' && this.host.forward)
      return this.host.forward(event, origin, 'local' in spend ? { ...options, allows: spend.local } : options)
    const unready = await this.host.load?.()
    if (unready)
      return { status: 'problem', problem: unready }
    const part = this.host.read()
    if (!part) {
      this.dispose()
      this.host.forget?.()
      return { status: 'problem', problem: 'The card takes no more events: its card ended it, or its chat is archived.' }
    }
    const loaded = await this.host.script()
    if (!loaded)
      return { status: 'problem', problem: 'The card of the part is not there now.' }
    const state = base ? base.state : part.state
    // The storage of the recipe stays locked from the read of the script to the change of the ledger, and it keeps the
    // value of the event only after the host applied the change, so an event that fails stores nothing.
    const step = await this.host.withStored(loaded.script, async (stored): Promise<StoredStep<RunStep>> => {
      if (handedOver())
        return { result: { handedOver: true } }
      const outcome = loaded.script.explainOn(event, part.data, state, loaded.card, stored, this.running())
      if ('problem' in outcome)
        return { result: { problem: outcome.problem } }
      const effects: CardEffects = outcome.effects ?? {}
      // A send, an open, or a save needs the hand of the owner. An event of the model with one of them changes nothing,
      // so the owner presses it on the card and gets all of its effects at once, for example "Finish and export".
      const press = (['send', 'open', 'save'] as const).filter(effect => effects[effect] !== undefined)
      if (origin === 'model' && press.length)
        return { result: { press } }
      // The state under the hand is stored at the end of a drag, also when the end itself changes nothing.
      const update = effects.update ?? (base && { state: base.state, text: base.text })
      const text = update?.text ?? part.text

      const change: CardPartChange = {}
      let repeating: { name: string, timer: CardTimer } | undefined
      if (update) {
        change.state = update.state
        change.text = text
      }
      // A refusal calls nothing. A missed time is not made up, so it calls nothing and plays no emotion. While the reply of
      // the model runs, its ask and its report go back to it. The calls take their share before a timer keeps what is left.
      const missed = event.missed !== undefined
      const toModel = origin === 'model' && !afterReply
      const calls = !toModel && !quiet && !missed
      const report = calls && effects.report && await this.take(spend, 'report') ? effects.report : undefined
      // An answer cannot reach a part that ended, so an ended part asks and fetches nothing.
      const askCall = calls && !effects.end && effects.ask ? { ...effects.ask, taken: await this.take(spend, 'ask') } : undefined
      // A request that the host does not send takes no share, and the card gets its refusal.
      const fetchCall = !quiet && !missed && !effects.end && effects.fetch ? { request: effects.fetch, taken: !effects.fetch.refused && await this.take(spend, 'fetch') } : undefined
      // What the press still allows goes on to the timer and the calls of the event, and the ledger keeps it for them.
      let handOn: CardBudget | undefined
      if ('id' in spend)
        handOn = { id: spend.id, allows: [] }
      else if (spend.local.length)
        handOn = { id: nanoid(), allows: [...spend.local] }
      const plan = this.planOf(effects.run)
      // The model reads the actions of the part as the event leaves it, where it acts next. They are read before the
      // writes, because a recipe that turns off meanwhile frees its module.
      const listed = toModel && !effects.end ? loaded.script.explainActions(part.data, update ? update.state : state, loaded.card, effects.store ? effects.store.value : stored, this.runningAfter(plan)) : undefined

      if (effects.end) {
        change.ended = true
      }
      else if (effects.wake && 'stop' in effects.wake) {
        // The ledger knows the chain of the timer: a stop from another chain stops that chain, and a stop from the chain
        // itself leaves it on.
        change.timers = { [effects.wake.name]: null }
        change.stop = fromTimer?.chain ? { from: fromTimer.chain } : {}
      }
      else if (effects.wake && !options.endsTimer) {
        // A timer comes no sooner than the shortest wake after now.
        const { name, value, every } = effects.wake
        const at = wakeTimeOf(effects.wake, Date.now())
        // The events of a timer keep its chain, and every other event starts a new one.
        const chain = fromTimer?.chain ?? nanoid()
        // A timer that an event of a timer sets comes again, and so does a timer with `every`. It runs while the owner is
        // away, so it waits for `timers`, as an ask waits for `model`.
        const capability = this.host.capability('timers')
        const purpose = this.host.purpose('timers')
        // A repeat asks no more when the owner allows `timers` always, or allowed its chain for the purpose of now. It then
        // goes with the change of this event, so a repeat that cannot be set fails the event.
        const repeat = Boolean(fromTimer || every)
        const allowed = repeat && (capability === 'allowed' || (fromTimer?.repeats === true && capability !== 'missing' && fromTimer.purpose === purpose))
        const timer: CardTimer = { at, value, chain, ...(every ? { every } : {}), ...(allowed ? { repeats: true as const, purpose } : {}), ...(handOn ? { budget: handOn.id } : {}) }
        if (repeat && !allowed) {
          repeating = { name, timer }
        }
        else {
          change.timers = { [name]: timer }
          change.budget = handOn
        }
      }
      // The uses of the event go in its change, so the ledger keeps its timer, its questions, and the work of its calls
      // with its state, or none of them. The calls start after the change applied, and the refusals run after the event.
      const starts: CallStart[] = []
      const refusals: Array<() => Promise<unknown>> = []
      if (repeating)
        this.addUse(change, starts, refusals, 'timers', repeating.name, fromTimer, { kind: 'timers', next: repeating }, work)
      // A missed time makes no call. The card still hears that its ask or its fetch did not run, so it does not wait.
      if (missed && !quiet && !effects.end) {
        const { ask, fetch } = effects
        if (ask)
          refusals.push(() => this.refuse(ask.name ?? 'answer', 'missed', fromTimer, false, work))
        if (fetch)
          refusals.push(() => this.refuse(fetch.name, 'missed', fromTimer, false, work))
      }
      if (askCall) {
        const { prompt, name = 'answer', taken } = askCall
        if (taken)
          this.addUse(change, starts, refusals, 'model', name, fromTimer, { kind: 'model', prompt, text, ...(handOn ? { budget: handOn.id } : {}) }, work)
        else
          refusals.push(() => this.refuse(name, 'limit', fromTimer, false, work))
      }
      if (fetchCall) {
        const { request, taken } = fetchCall
        if (taken)
          this.addUse(change, starts, refusals, 'network', request.name, fromTimer, { kind: 'network', request, ...(handOn ? { budget: handOn.id } : {}) }, work)
        else
          refusals.push(() => this.refuse(request.name, request.refused ? 'request' : 'limit', fromTimer, false, work))
      }
      const stops: string[] = []
      for (const run of plan) {
        const { name } = run
        if ('stop' in run) {
          stops.push(name)
          continue
        }
        // A refusal calls nothing, and an ended part has no place for a script.
        if (quiet || effects.end)
          continue
        // A missed time is not made up, and a preview runs no script. The card hears both, so it does not wait.
        if (missed || !this.host.runScript) {
          refusals.push(() => this.refuse(`${name}:done`, missed ? 'missed' : 'missing', fromTimer, false, work))
          continue
        }
        change.calls = [...change.calls ?? [], { operation: 'run', event: `${name}:done`, ...(fromTimer ? { from: fromTimer } : {}) }]
        const begins = { name, value: run.value, part: { ...part, state: update ? update.state : state, text }, stored: effects.store ? effects.store.value : stored }
        starts.push(started => void this.runScript({ ...begins, work: started }, fromTimer, change.budget?.id))
      }
      if (handOn && (change.holds?.length || change.calls?.length))
        change.budget = handOn
      if ('state' in change || change.text !== undefined || change.ended)
        change.version = part.rev
      const declared = loaded.script.storage()
      if (effects.store && declared)
        change.store = { value: effects.store.value, version: declared.version }

      const applied = Object.keys(change).length ? await this.host.apply(change, work) : { stopped: [], works: [] }
      if (!applied)
        return { result: { handedOver: true } }
      if ('problem' in applied)
        return { result: { problem: applied.problem } }
      // A script can return its state as it was, for example from a branch that takes every other event, so an update
      // alone does not change the card, and a stop of a timer that is not there changes nothing. The model reads this as
      // whether its event changed what the card keeps.
      const changed = Boolean(change.ended) || Boolean(applied.timers)
        || (update !== undefined && (!isEqual(update.state, state) || text !== part.text))
        || (change.store !== undefined && !isEqual(change.store.value, stored))
      // Every origin keeps the storage, an event of the model included.
      return { result: { effects, applied, change, starts, stops, refusals, update, text, changed, report, listed, missed, toModel }, store: effects.store }
    })
    if ('handedOver' in step)
      return HANDED_OVER
    if ('problem' in step)
      return { status: 'problem', problem: step.problem }
    if ('press' in step)
      return { status: 'done', changed: false, text: part.text, ...(afterReply ? {} : { model: { press: step.press } }) }
    const { effects, applied, change, starts, stops, refusals, text, changed, report, listed, missed, toModel } = step
    // A stop that ended a chain also removed its other members, and the card hears their stop after this event.
    for (const name of applied.stopped)
      later.push(this.dispatch({ name, value: { stopped: true } }, 'answer', { quiet: true, endsTimer: true }))
    stops.forEach(name => this.stopScript(name))
    applied.works.forEach((work, index) => starts[index]?.(work))
    if (handedOver())
      return { status: 'done', changed, text }
    later.push(...refusals.map(refuse => refuse()))

    // The end of an activity is the moment that a card reports most, so the report goes out before the part closes. A
    // report has no answer, so one over the limit drops.
    if (report)
      this.host.report(report)
    // An emotion costs nothing, so every event on time shows it. A refusal or a stop is no time of the card, and a card
    // that reads it as one shows the emotion of that time. A line comes only with the answer of an ask, which paid for it.
    if ((effects.act && !missed && !quiet) || line)
      this.host.act({ ...effects.act, ...(line ? { line } : {}) })
    const model: CardModelEffects = {}
    if (toModel) {
      if (effects.ask && !effects.end)
        model.ask = { prompt: effects.ask.prompt, name: effects.ask.name ?? 'answer' }
      if (effects.report)
        model.report = effects.report
      // Only a question that the ledger kept waits, so the list comes from the change that the host applied.
      if (applied.waits?.length)
        model.waits = applied.waits
    }

    // The last press of a card can end it and give a file or a message at once, for example "Finish and export".
    const hand: CardHandEffects = {}
    if (origin === 'hand') {
      if (effects.send)
        hand.send = effects.send
      if (this.host.capability('files') !== 'missing') {
        if (effects.open)
          hand.open = effects.open
        if (effects.save)
          hand.save = effects.save
      }
      // The budget that a timer or a call of this event took goes to the ledger, and the event of the file shares it.
      const ledgerBudget = change.budget?.id
      if (hand.save?.name) {
        if ('id' in spend)
          hand.receipt = { budget: spend.id }
        else
          hand.receipt = ledgerBudget ? { budget: ledgerBudget } : { allows: [...spend.local] }
      }
    }
    const done: CardDispatchResult = {
      status: 'done',
      changed,
      text,
      hand: Object.keys(hand).length ? hand : undefined,
      model: Object.keys(model).length ? model : undefined,
      actions: listed && 'actions' in listed && listed.actions.length ? listed.actions : undefined,
    }
    if (effects.end)
      this.dispose()
    return done
  }

  /** Takes one call: from the budget that the event spends, or else from the minute of the part. */
  private async take(spend: Spend, call: CardCall) {
    if ('id' in spend) {
      if (await this.host.take(spend.id, call))
        return true
    }
    else {
      const index = spend.local.indexOf(call)
      if (index >= 0) {
        spend.local.splice(index, 1)
        return true
      }
    }
    const now = Date.now()
    const last = this.freeCalls[call]
    if (last !== undefined && now - last < FREE_CALL_INTERVAL_MS)
      return false
    this.freeCalls[call] = now
    return true
  }

  /**
   * Puts a use of a capability into the change of its event. A use that the recipe allows runs at once, and a use that
   * waits for the owner becomes a question, which takes the place of an older question of the same kind and event. A
   * recipe without the capability gets a refusal after the event.
   */
  private addUse(change: CardPartChange, starts: CallStart[], refusals: Array<() => Promise<unknown>>, kind: CardHeldKind, event: string, from: CardSource | undefined, use: CardCapabilityUse, work: string | undefined) {
    const capability = this.host.capability(kind)
    if (capability === 'missing') {
      refusals.push(() => this.refuse(event, 'missing', from, kind === 'timers', work))
      return
    }
    if (capability === 'allowed')
      this.addAllowed(change, starts, use, event, from)
    else
      change.holds = [...change.holds ?? [], { event, ...(from ? { from } : {}), use }]
  }

  /**
   * Puts a use that runs at once into a change: the next time of a timer, with `repeats` and the purpose of now, or a
   * call, whose start `starts` keeps in the order of `change.calls`.
   */
  private addAllowed(change: CardPartChange, starts: CallStart[], use: CardCapabilityUse, event: string, from: CardSource | undefined) {
    if (use.kind === 'timers') {
      const { name, timer } = use.next
      change.timers = { ...change.timers, [name]: { ...timer, repeats: true, purpose: this.host.purpose('timers') } }
      return
    }
    const operation = use.kind === 'model' ? 'ask' : 'fetch'
    change.calls = [...change.calls ?? [], { operation, event, ...(from ? { from } : {}) }]
    // The call runs on after its start, and its answer spends the budget of the change.
    starts.push(work => void this.answer(work, operation, event, from, change.budget?.id, this.requestOf(use)))
  }

  private requestOf(use: Exclude<CardCapabilityUse, { kind: 'timers' }>): CallRequest {
    return use.kind === 'model' ? signal => this.host.ask(use.prompt, use.text, signal) : signal => this.host.fetch(use.request, signal)
  }

  /**
   * Waits for the answer of a call and runs it. The answer ends the work after it ran and after its refusals ran, so a
   * stop of the chain while the call is on its way drops what the answer and its refusals set.
   */
  private async answer(work: string, operation: 'ask' | 'fetch', event: string, from: CardSource | undefined, budget: string | undefined, request: CallRequest) {
    const signal = this.calls.signal
    try {
      const answer = await request(signal)
      if (signal.aborted)
        return
      const value = 'error' in answer ? { error: answer.error } : answer.value
      const line = operation === 'ask' && !('error' in answer) ? lineOf(answer.value) : undefined
      await this.dispatch({ name: event, value }, 'answer', { ...(budget ? { budget } : { allows: [] }), ...(line ? { line } : {}), ...(from ? { fromTimer: from } : {}), work })
    }
    catch (error) {
      console.warn('[cards] The answer of a call did not run:', error)
    }
    finally {
      await this.host.end(work)
    }
  }
}
