import type { Emotion } from '../../constants/emotions'
import type { ChatHistoryItem, ChatSlicesPart } from '../../types/chat'
import type { CardAction, CardEffects, CardEvent, CardFetchRequest, CardScript } from './script'

import { millisecondsInMinute } from 'date-fns/constants'
import { nanoid } from 'nanoid'

import { wakeTimeOf } from './script'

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

/** The effects that call the model or the network. */
export type CardCall = 'ask' | 'fetch' | 'report'

/**
 * The capabilities that a card uses at the moment it needs them. The owner allows each use, or allows it always, so the
 * recipe editor shows a switch for these. Files need no switch, because the owner picks each file and saves each file.
 */
export const CARD_HELD_KINDS = ['model', 'network', 'timers'] as const

export type CardHeldKind = typeof CARD_HELD_KINDS[number]

/**
 * A use that waits for the owner, with the purpose that the recipe gave when the card asked. The question shows this
 * purpose, and the use runs only while the recipe still gives it.
 */
export interface CardHeldUse {
  /**
   * Which question it is, unique across runtimes. An answer names it, so two windows that answer one question decide it
   * once, and an answer to a question of an earlier runtime decides nothing.
   */
  id: string
  kind: CardHeldKind
  purpose: string
  /** The timer that comes again and waits, so the question says when it comes: the words of the card, or its next time. */
  timer?: { at: number, every?: string }
}

/** Whether a recipe can use a capability: it did not declare it, the owner allows each use, or the owner allows it always. */
export type CardCapability = 'missing' | 'ask' | 'allowed'

/** The part as the runtime reads it. */
export interface CardPartView {
  data: unknown
  /** Undefined before the first event. */
  state?: unknown
  text: string
}

/** A timer that a card set, as its owner keeps it. Its event is `{ name, value }`, with the name of the timer. */
export interface CardTimer {
  /** When it fires next, in milliseconds since the Unix epoch. */
  at: number
  value?: unknown
  /** The words of the card for how the timer comes again. The question and the lists of timers show them. */
  every?: string
  /**
   * The owner allowed the timer to come again, in a question or by always allowing `timers`, for the purpose `purpose`.
   * The timers that its events set come again without a question while the recipe gives that purpose.
   */
  repeats?: true
  purpose?: string
  /**
   * The chain of the timer. The timers that its events set keep it, and a timer that another event sets starts a new
   * one. A stop from outside the chain stops all of its timers, and a late answer of the chain sets nothing.
   */
  chain?: string
  /** The calls that the press before it still allows. */
  allows?: CardCall[]
}

/**
 * Why a use did not run: the owner said no, the recipe did not declare the capability, the card used its calls, the
 * code or the purpose of its recipe changed while it waited for the owner or the part went to another context, or the
 * event came for a missed time, which makes no call.
 */
export type CardRefusal = 'owner' | 'missing' | 'limit' | 'replaced' | 'missed'

/**
 * A change of the part. `timers` sets the timers of the part by name, or removes one with null. A part that ended keeps
 * no timers. `stop` marks a removal as the stop of the card, from the chain `from` of the event that stops. `chain` is
 * the chain that the runtime knows for the stopped name, for a timer whose entry is gone while its answer is on its way.
 */
export interface CardPartChange {
  state?: unknown
  text?: string
  ended?: true
  timers?: Record<string, CardTimer | null>
  stop?: { from?: string, chain?: string }
}

/**
 * What the host did beyond a change: a stop from outside the chain of the stopped timer stopped the chains `chains`,
 * and removed their other timers `stopped`, whose card hears their stop.
 */
export interface CardChainStop {
  chains: string[]
  stopped: string[]
}

/** What the runtime of a part reaches outside it. The chat and a preview each give their own. */
export interface CardPartHost {
  /** The script of the part. Undefined when its card is gone, for example after the recipe was turned off. */
  script: () => Promise<{ script: CardScript, card?: string } | undefined>
  /** Loads what `read` needs, for example the messages of a session that no window opened since the start. */
  load?: () => Promise<void>
  /** The part now. Undefined when the part takes no more events: it ended, its chat is archived, or it is gone. */
  read: () => CardPartView | undefined
  /** The part takes no more events, for example after its chat was archived. The owner of the runtime drops it. */
  forget?: () => void
  write: (change: CardPartChange) => Promise<CardChainStop | void>
  capability: (kind: CardHeldKind | 'files') => CardCapability
  /** The purpose that the recipe gives for a capability now. */
  purpose: (kind: CardHeldKind) => string
  /** The storage of the recipe as `script` reads it, or `null` for a module that declares none. */
  stored: (script: CardScript) => Promise<unknown>
  /** Keeps a new storage of the recipe with the version that `script` declares. */
  store: (script: CardScript, value: unknown) => Promise<void>
  /** Shows that a use waits for the owner, or hides it with undefined. */
  hold: (use: CardHeldUse | undefined) => void
  /**
   * The question about a next time that the event of the timer `fired` asked for left: the owner answered it, or the
   * card or a stop took it away. The fired timer that kept the question for a restart leaves.
   */
  closeKept?: (fired: { name: string, chain?: string }) => void
  /**
   * Keeps the question about the next time `next` that follows from the timer `fired`, so a restart or another
   * context asks it again. The chat keeps it in the index of the timers, and a preview keeps nothing.
   */
  keepAsking?: (fired: NonNullable<CardDispatchOptions['fromTimer']>, next: { name: string, timer: CardTimer }) => void
  /**
   * Whether the chain `chain` stopped in any context of the app since its start, and marks one as stopped. An answer
   * of a stopped chain that comes later, also in another context, sets no timer.
   */
  chainStopped?: (chain: string) => boolean
  stopChain?: (chain: string) => void
  allowAlways: (kind: CardHeldKind) => Promise<void>
  ask: (prompt: string, text: string, signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>
  fetch: (request: CardFetchRequest, signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>
  report: (text: string) => void
  /** Shows an emotion on the character beside the chat, and says the line of an answer with its voice. */
  act: (act: { emotion?: Emotion, line?: string }) => void
  /**
   * Runs an event of the part in the context that runs the cards now. A released runtime hands on each event that has
   * not started, for example the answer of an ask that was on its way. Only the chat gives it.
   */
  forward?: (event: CardEvent, origin: Exclude<CardEventOrigin, 'wake'>, options: CardDispatchOptions) => Promise<CardDispatchResult>
}

/** The effects that the view of the part runs, because they need the hand of the owner in that view. */
export interface CardHandEffects {
  send?: string
  open?: { name: string, accept?: string }
  save?: { fileName?: string, text: string, type?: string, name?: string }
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
}

/**
 * How one event runs.
 * - `base`: the state that a drag draws now, so the event reads the state under the hand.
 * - `allows`: the budget of the press that the event follows from. The event takes its calls from this same array.
 * - `quiet`: the event brings a refusal or a stop, so it makes no call and shows no emotion.
 * - `endsTimer`: the event brings the refusal or the stop of a timer, so it sets no timer. A timer that the owner refused
 *   or stopped does not come back, also when the card reads the event as the time of the timer. The refusal of an ask or
 *   a fetch can set a timer, for example to try again later.
 * - `line`: the line of the answer of an ask, which the character says with the emotion of the event.
 * - `afterReply`: an event of the model that waited for the end of its reply. No model reads its result, so its ask and
 *   its report go out as the calls of an answer do.
 * - `fromTimer`: the event follows from the timer `name`: the event of the timer, and its answers and refusals.
 *   `repeats` says that the owner allowed the timer to come again, and `chain` names the chain of the timer.
 */
export interface CardDispatchOptions {
  base?: { state: unknown, text: string }
  allows?: CardCall[]
  quiet?: true
  endsTimer?: true
  line?: string
  afterReply?: true
  fromTimer?: { name: string, repeats: boolean, chain?: string, purpose?: string }
}

/**
 * The event of a timer and how it runs, as the chat and a preview fire it. A missed time carries `missed` and no calls
 * of the press before it.
 */
export function timerEvent(name: string, timer: CardTimer, missed: boolean): { event: CardEvent, options: CardDispatchOptions } {
  return {
    event: { name, value: timer.value, ...(missed ? { missed: timer.at } : {}) },
    options: {
      allows: missed ? [] : [...(timer.allows ?? [])],
      fromTimer: fromTimerOf(name, timer),
    },
  }
}

/**
 * The chain that a stop of the card ends: the chain of the stopped timer, or else the chain that the runtime knows for
 * its name. A stop from that chain itself ends no chain, for example an alarm that stops itself and sets a snooze.
 */
export function chainOfStop(stopped: CardTimer | undefined, stop: NonNullable<CardPartChange['stop']>) {
  const chain = stopped?.chain ?? stop.chain
  return chain !== stop.from ? chain : undefined
}

/** The timer `name` as the events that follow from it name it. */
export function fromTimerOf(name: string, timer: CardTimer): NonNullable<CardDispatchOptions['fromTimer']> {
  return { name, repeats: Boolean(timer.repeats), ...(timer.chain ? { chain: timer.chain } : {}), ...(timer.purpose !== undefined ? { purpose: timer.purpose } : {}) }
}

/** What an event did. */
export type CardDispatchResult
  = | { status: 'done', changed: boolean, text: string, hand?: CardHandEffects, model?: CardModelEffects, actions?: CardAction[] }
    | { status: 'problem', problem: string }

/**
 * The part that `partId` names in a stored reply, while it takes events: its card did not end it. Two parts of one kind
 * live side by side, for example two reminders, so each event names its part.
 */
export function livePartOf(messages: readonly ChatHistoryItem[], messageId: string, partId: string): ChatSlicesPart | undefined {
  const message = messages.find(entry => entry.id === messageId)
  if (message?.role !== 'assistant' || !message.slices)
    return undefined
  const part = message.slices.find(slice => slice.type === 'part' && slice.id === partId)
  return part?.type === 'part' && !part.ended ? part : undefined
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

/** What an event of a timer returns in a runtime that went to another context. That context fires the timer again. */
const HANDED_OVER: CardDispatchResult = { status: 'problem', problem: 'The card went to another context, which runs this time of its timer.' }

/** Each press of the owner allows one of each call in the events that follow from it. */
const PRESS_ALLOWS: readonly CardCall[] = ['ask', 'fetch', 'report']

/**
 * A part calls without a press at most once in this time for each kind of call, for example a fetch on an hourly wake
 * or a report at the end of a timer that the model started. A card that loops costs at most one model call and one
 * request a minute.
 */
const FREE_CALL_INTERVAL_MS = millisecondsInMinute

/** A use that waits for the owner. */
interface HeldUse {
  kind: CardHeldKind
  /** The event that the answer of the use comes back as, which is the name of the timer for `timers`. */
  event: string
  /** The timer that the event of the use follows from, with its chain. */
  fromTimer?: CardDispatchOptions['fromTimer']
  /**
   * The next time that an event or an answer of a timer asks for. The index of the timers keeps the question while the
   * use waits, so the context that runs the timers next asks again, without the event.
   */
  next?: { name: string, timer: CardTimer }
  /** The purpose and the script of the recipe when the card asked. A use runs only while both stay. */
  purpose: string
  script: CardScript
  run: () => Promise<void>
  refuse: (reason: CardRefusal) => Promise<void>
  /** What the question of the use shows. */
  question: CardHeldUse
}

/**
 * Runs the events of one part through its card script and applies their effects. One runtime lives for each part that
 * takes events, in the place that owns the part: the chat session for a part in the chat, and the preview for a part
 * in Settings. A view only draws the part and sends the events of the hand.
 *
 * A press of the owner allows one ask, one fetch, and one report in the events that follow from it, its answers and
 * its wakes. The events of one press share one budget: each event takes its calls before its timer and its answers
 * get what is left. A timer keeps what was left when it was set, also across a restart. Without a press, a part makes
 * each kind of call at most once a minute. A call over that comes back to the card as a refusal, and an event that
 * brings a refusal makes no call, so a card never calls in a loop.
 *
 * The runtime gives the timers that an event sets to the host in `CardPartChange.timers`. The owner of the runtime keeps
 * and fires them, also after the part is gone. The uses that wait for the owner wait in a row. A newer use of the same
 * kind and event takes the place of an older one. `dispose` stops the calls on their way, and the part keeps what it stored.
 */
export class CardPartRuntime {
  /** The uses that wait for the owner, in the order that the events made them. The owner answers them one by one. */
  private held: HeldUse[] = []
  /**
   * The budget of the press that each timer of the part keeps, by the name of the timer, while the runtime lives. The
   * answers of the same press spend the same array, so a press allows each call once. A timer that fires after a
   * restart reads the copy that it stored.
   */
  private wakeAllows = new Map<string, CardCall[]>()
  /** The chains that a stop ended while the runtime lives. An answer of them that comes later sets nothing. */
  private stopped = new Set<string>()
  /**
   * The chain of each timer that fired here or that this runtime set, by its name, while the runtime lives. A stop by
   * name finds the chain of a timer whose entry is gone, for example while an answer of its event is on its way.
   */
  private chains = new Map<string, string>()
  private calls = new AbortController()
  /** The part went to another context, which runs its events and answers its questions from then on. */
  private released = false
  /** Events run one at a time, so each one reads the state that the one before it wrote. */
  private queue: Promise<unknown> = Promise.resolve()
  /** When the part last made each kind of call without a press. */
  private freeCalls: Partial<Record<CardCall, number>> = {}

  constructor(private readonly host: CardPartHost) {}

  /** Runs one event, after the events before it. {@link CardDispatchOptions} says how. */
  dispatch(event: CardEvent, origin: CardEventOrigin, options: CardDispatchOptions = {}): Promise<CardDispatchResult> {
    // A timer that fires while the runtime lives spends the array that the answers of its press spend. A missed time
    // brings no calls.
    const live = origin === 'wake' && event.missed === undefined ? this.wakeAllows.get(event.name) : undefined
    if (origin === 'wake')
      this.wakeAllows.delete(event.name)
    const allows = live ?? options.allows ?? (origin === 'hand' ? [...PRESS_ALLOWS] : [])
    const run = this.queue.then(() => this.run(event, origin, allows, options))
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * The answer of the owner to the question `id`. Only the first use that waits takes it, so a second answer to the
   * same question, for example from another window, decides nothing. The next use shows its question then.
   */
  async decide(choice: 'once' | 'always' | 'deny', id: string) {
    const held = this.held[0]
    if (held?.question.id !== id)
      return
    this.setHeld(this.held.slice(1))
    if (choice === 'deny') {
      await held.refuse('owner')
      return
    }
    // The owner allowed what the question showed. A recipe that changed its code or its purpose meanwhile asks again,
    // so an approval never runs a use or grants a capability that the owner did not see.
    const current = await this.host.script()
    if (current?.script !== held.script || this.host.purpose(held.kind) !== held.purpose) {
      await held.refuse('replaced')
      return
    }
    if (choice === 'always')
      await this.host.allowAlways(held.kind)
    await held.run()
  }

  /** The next time that the event of the fired timer `name` of the chain `chain` asks the owner for, while it waits. */
  askingFor(name: string, chain: string | undefined) {
    return this.held.find(use => use.next && use.fromTimer?.name === name && use.fromTimer.chain === chain)?.next
  }

  /**
   * Asks the owner again for the next time `next` that the fired timer `fromTimer` asked for before a restart or a
   * hand-over. Its event ran already, so only its question comes back.
   */
  restoreNext(fromTimer: NonNullable<CardDispatchOptions['fromTimer']>, next: { name: string, timer: CardTimer }) {
    const restore = this.queue.then(async () => {
      const loaded = await this.host.script()
      if (loaded)
        this.askNextTime(next.name, next.timer, [...(next.timer.allows ?? [])], fromTimer, loaded.script, true)
    })
    this.queue = restore.catch(() => {})
    return restore
  }

  /**
   * The chain `chain` stopped: a stop from outside the chain, in the list of timers or by another event of the card,
   * removed its timers. An answer of the chain that comes later sets no timer. A question of the chain that waits goes
   * without a refusal, because a refusal of a timer removes the timer of its name, which can be a new timer.
   */
  stop(chain: string) {
    this.stopped.add(chain)
    this.host.stopChain?.(chain)
    this.setHeld(this.held.filter(use => use.fromTimer?.chain !== chain))
  }

  /**
   * The part goes to another context, which runs its events from now on. A call on its way goes on, and its answer runs
   * there, so a paid answer is not lost. A use that waits for the owner comes back to the card as `replaced`, because
   * an answer of the owner reaches only that context. Such a refusal of a timer removes no timer, because the owner did
   * not refuse it. A next time that follows from a timer goes without a refusal: the index keeps the question, and
   * the next context asks again.
   */
  release() {
    const waiting = this.held.filter(use => !use.next)
    if (this.held.length)
      this.host.hold(undefined)
    this.held = []
    this.released = true
    for (const use of waiting)
      void this.refuse(use.event, 'replaced', use.fromTimer, use.kind === 'timers' ? true : undefined)
  }

  dispose() {
    this.calls.abort()
    this.calls = new AbortController()
    if (this.held.length)
      this.host.hold(undefined)
    this.held = []
    this.wakeAllows.clear()
    this.chains.clear()
  }

  private isStopped(chain: string) {
    return this.stopped.has(chain) || (this.host.chainStopped?.(chain) ?? false)
  }

  private async run(event: CardEvent, origin: CardEventOrigin, allows: CardCall[], options: CardDispatchOptions): Promise<CardDispatchResult> {
    const { base, line, fromTimer } = options
    if (origin === 'wake' && fromTimer?.chain)
      this.chains.set(fromTimer.name, fromTimer.chain)
    const quiet = options.quiet ?? false
    const afterReply = options.afterReply ?? false
    // After the release, an event that starts runs in the next context. That context fires again a timer whose event did
    // not finish here, so an event of a timer writes nothing more here, and makes no call, report, or emotion.
    const handedOver = () => origin === 'wake' && this.released
    if (handedOver())
      return HANDED_OVER
    if (this.released && origin !== 'wake' && this.host.forward)
      return this.host.forward(event, origin, { ...options, allows })
    await this.host.load?.()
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
    const stored = await this.host.stored(loaded.script)
    if (handedOver())
      return HANDED_OVER
    const outcome = loaded.script.explainOn(event, part.data, state, loaded.card, stored)
    if ('problem' in outcome)
      return { status: 'problem', problem: outcome.problem }
    const effects: CardEffects = outcome.effects ?? {}
    // A send, an open, or a save needs the hand of the owner. An event of the model with one of them changes nothing, so
    // the owner presses it on the card and gets all of its effects at once, for example "Finish and export".
    const press = (['send', 'open', 'save'] as const).filter(effect => effects[effect] !== undefined)
    if (origin === 'model' && press.length)
      return { status: 'done', changed: false, text: part.text, ...(afterReply ? {} : { model: { press } }) }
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
    // the model runs, its ask and its report go back to it. The calls take their share before a timer stores what is left.
    const missed = event.missed !== undefined
    const toModel = origin === 'model' && !afterReply
    const calls = !toModel && !quiet && !missed
    const report = calls && effects.report && this.take(allows, 'report') ? effects.report : undefined
    // An answer cannot reach a part that ended, so an ended part asks and fetches nothing.
    const askCall = calls && !effects.end && effects.ask ? { ...effects.ask, taken: this.take(allows, 'ask') } : undefined
    const fetchCall = !quiet && !missed && !effects.end && effects.fetch ? { request: effects.fetch, taken: this.take(allows, 'fetch') } : undefined
    // The model reads the actions of the part as the event leaves it, where it acts next. They are read before the
    // writes, because a recipe that turns off meanwhile frees its module.
    const listed = toModel && !effects.end ? loaded.script.explainActions(part.data, update ? update.state : state, loaded.card, effects.store ? effects.store.value : stored) : undefined

    if (effects.end) {
      change.ended = true
    }
    else if (effects.wake && 'stop' in effects.wake) {
      change.timers = { [effects.wake.name]: null }
      this.wakeAllows.delete(effects.wake.name)
      // A question about the next time of the timer goes too. The host knows the chain of the timer: a stop from another
      // chain stops that chain, and a stop from the chain itself leaves it on, for example an alarm that sets a snooze.
      const known = this.chains.get(effects.wake.name)
      change.stop = { ...(fromTimer?.chain ? { from: fromTimer.chain } : {}), ...(known ? { chain: known } : {}) }
      this.drop('timers', effects.wake.name)
    }
    else if (effects.wake && !options.endsTimer && (!fromTimer?.chain || !this.isStopped(fromTimer.chain))) {
      // A timer comes no sooner than the shortest wake after now.
      const { name, value, every } = effects.wake
      const at = wakeTimeOf(effects.wake, Date.now())
      // The events of a timer keep its chain, and every other event starts a new one.
      const chain = fromTimer?.chain ?? nanoid()
      // The owner allowed the chain for a purpose. A recipe that gives `timers` another purpose now asks again.
      const allowed = fromTimer?.repeats === true && fromTimer.purpose === this.host.purpose('timers')
      const timer: CardTimer = { at, value, chain, ...(every ? { every } : {}), ...(allowed ? { repeats: true as const, purpose: fromTimer.purpose } : {}), ...(allows.length ? { allows: [...allows] } : {}) }
      // A timer that an event of a timer sets comes again, and so does a timer with `every`. It runs while the owner is
      // away, so it waits for `timers`, as an ask waits for `model`. The events of an allowed timer ask no more.
      if ((fromTimer || every) && !allowed) {
        repeating = { name, timer }
      }
      else {
        change.timers = { [name]: timer }
        this.wakeAllows.set(name, allows)
        this.chains.set(name, chain)
        // A timer that runs now takes the place of a question about a timer of its name.
        this.drop('timers', name)
      }
    }
    // The storage is local data like the state, so every origin keeps it, an event of the model included.
    if (effects.store)
      await this.host.store(loaded.script, effects.store.value)
    const chainStop = Object.keys(change).length ? await this.host.write(change) : undefined
    // A stop that ended a chain also removed its other timers, and the card hears their stop after this event.
    for (const chain of chainStop?.chains ?? [])
      this.stop(chain)
    for (const name of chainStop?.stopped ?? [])
      void this.dispatch({ name, value: { stopped: true } }, 'answer', { quiet: true, endsTimer: true })
    if (handedOver())
      return { status: 'done', changed: Boolean(update) || Boolean(change.ended), text }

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
    }
    const done: CardDispatchResult = {
      status: 'done',
      changed: Boolean(update) || Boolean(change.ended),
      text,
      hand: Object.keys(hand).length ? hand : undefined,
      model: Object.keys(model).length ? model : undefined,
      actions: listed && 'actions' in listed && listed.actions.length ? listed.actions : undefined,
    }
    if (effects.end) {
      this.dispose()
      return done
    }

    if (repeating)
      this.askNextTime(repeating.name, repeating.timer, allows, fromTimer, loaded.script, fromTimer !== undefined)
    // A missed time makes no call. The card still hears that its ask or its fetch did not run, so it does not wait.
    if (missed && !quiet) {
      if (effects.ask)
        void this.refuse(effects.ask.name ?? 'answer', 'missed', fromTimer)
      if (effects.fetch)
        void this.refuse(effects.fetch.name, 'missed', fromTimer)
    }
    if (askCall) {
      const { prompt, name = 'answer', taken } = askCall
      if (taken)
        this.use('model', () => this.ask(prompt, name, text, allows, fromTimer), name, loaded.script, fromTimer)
      else
        void this.refuse(name, 'limit', fromTimer)
    }
    if (fetchCall) {
      const { request, taken } = fetchCall
      if (taken)
        this.use('network', () => this.fetch(request, allows, fromTimer), request.name, loaded.script, fromTimer)
      else
        void this.refuse(request.name, 'limit', fromTimer)
    }
    return done
  }

  /** Takes one call: from what the press allows, or else from the minute of the part. */
  private take(allows: CardCall[], call: CardCall) {
    const index = allows.indexOf(call)
    if (index >= 0) {
      allows.splice(index, 1)
      return true
    }
    const now = Date.now()
    const last = this.freeCalls[call]
    if (last !== undefined && now - last < FREE_CALL_INTERVAL_MS)
      return false
    this.freeCalls[call] = now
    return true
  }

  /** Sends the card the refusal of a use, as the event that its answer would have been. */
  private refuse(event: string, reason: CardRefusal, fromTimer?: CardDispatchOptions['fromTimer'], endsTimer?: true) {
    return this.dispatch({ name: event, value: { refused: true, reason } }, 'answer', { quiet: true, fromTimer, ...(endsTimer ? { endsTimer } : {}) })
  }

  /**
   * Drops the use of `kind` that waits with the event `event`, without a refusal, because a newer use of the same event or
   * a stop of the card takes its place.
   */
  private drop(kind: CardHeldKind, event: string) {
    this.setHeld(this.held.filter(use => use.kind !== kind || use.event !== event))
  }

  /**
   * Keeps the uses that wait, and shows the question of the first one when it is another use now. Every use leaves
   * through here, so a next time that a fired timer kept for a restart frees that timer however it leaves.
   */
  private setHeld(next: HeldUse[]) {
    const head = this.held[0]
    const left = this.held.filter(use => !next.includes(use))
    this.held = next
    if (next[0] !== head)
      this.host.hold(next[0]?.question)
    for (const use of left) {
      if (use.next && use.fromTimer)
        this.host.closeKept?.(use.fromTimer)
    }
  }

  /**
   * Asks the owner for the next time `name` of a timer that comes again, as the event of a timer or `every` sets it. An
   * approval writes it with `repeats` and the purpose that the owner saw.
   */
  private askNextTime(name: string, timer: CardTimer, allows: CardCall[], fromTimer: CardDispatchOptions['fromTimer'], script: CardScript, keptTimer: boolean) {
    const run = async () => {
      // A stop of the chain while the owner decided wins over the approval.
      if (this.isStopped(timer.chain!))
        return
      this.wakeAllows.set(name, allows)
      this.chains.set(name, timer.chain!)
      await this.host.write({ timers: { [name]: { ...timer, repeats: true, purpose: this.host.purpose('timers') } } })
    }
    this.use('timers', run, name, script, fromTimer, { at: timer.at, ...(timer.every ? { every: timer.every } : {}) }, keptTimer ? { name, timer } : undefined)
  }

  /** Runs a use of a capability, or holds it for the owner. A recipe without the capability gets a refusal. */
  private use(kind: CardHeldKind, run: () => Promise<void>, event: string, script: CardScript, fromTimer: CardDispatchOptions['fromTimer'], timer?: CardHeldUse['timer'], kept?: HeldUse['next']) {
    const refuse = async (reason: CardRefusal) => {
      // A refused next time leaves no timer behind. The timer that fired waits for this answer in the list of timers.
      if (kind === 'timers') {
        await this.host.write({ timers: { [event]: null } })
        await this.refuse(event, reason, fromTimer, true)
      }
      else {
        await this.refuse(event, reason, fromTimer)
      }
    }
    // The uses wait in a row, for example a fetch and a timer of "push every morning". A newer use of the same kind and
    // event replaces the older one without a refusal, also when it runs at once, so an answer to the older question
    // cannot undo it.
    const others = this.held.filter(held => held.kind !== kind || held.event !== event)
    const capability = this.host.capability(kind)
    // A next time that a fired timer kept and that runs or goes at once frees that timer, as an answer does.
    const closeKept = () => {
      if (kept && fromTimer)
        this.host.closeKept?.(fromTimer)
    }
    if (capability === 'missing') {
      this.setHeld(others)
      closeKept()
      void refuse('missing')
      return
    }
    if (capability === 'allowed') {
      this.setHeld(others)
      closeKept()
      void run()
      return
    }
    // An event that started before the release can still make a use. The answer of the owner reaches only the next
    // context, so the use goes back to the card.
    if (this.released) {
      this.setHeld(others)
      void this.refuse(event, 'replaced', fromTimer, kind === 'timers' ? true : undefined)
      return
    }
    const purpose = this.host.purpose(kind)
    const question: CardHeldUse = { id: nanoid(), kind, purpose, ...(timer ? { timer } : {}) }
    const use: HeldUse = { kind, event, ...(fromTimer ? { fromTimer } : {}), ...(kept ? { next: kept } : {}), purpose, script, run, refuse, question }
    this.setHeld([...others, use])
    if (kept && fromTimer)
      this.host.keepAsking?.(fromTimer, kept)
  }

  private async ask(prompt: string, name: string, text: string, allows: CardCall[], fromTimer: CardDispatchOptions['fromTimer']) {
    const signal = this.calls.signal
    const answer = await this.host.ask(prompt, text, signal)
    if (signal.aborted)
      return
    if ('error' in answer) {
      await this.dispatch({ name, value: { error: answer.error } }, 'answer', { allows, fromTimer })
      return
    }
    await this.dispatch({ name, value: answer.value }, 'answer', { allows, line: lineOf(answer.value), fromTimer })
  }

  private async fetch(request: CardFetchRequest, allows: CardCall[], fromTimer: CardDispatchOptions['fromTimer']) {
    const signal = this.calls.signal
    const response = await this.host.fetch(request, signal)
    if (signal.aborted)
      return
    await this.dispatch({ name: request.name, value: 'value' in response ? response.value : { error: response.error } }, 'answer', { allows, fromTimer })
  }
}
