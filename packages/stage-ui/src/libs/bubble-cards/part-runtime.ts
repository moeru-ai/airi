import type { ChatHistoryItem, ChatPartWake, ChatSlicesPart } from '../../types/chat'
import type { CardEffects, CardEvent, CardFetchRequest, CardScript } from './script'

/**
 * Where an event comes from. The origin decides which effects of the event apply:
 * - `hand`: a press, the end of a drag or a pinch, or a file that the owner picked. Every effect applies.
 * - `answer`: the answer of an ask or the response of a fetch. Every effect applies, except `send`, `open`, and `save`.
 * - `wake`: a wake of the card. The same effects as an answer apply.
 * - `model`: an event from the model in a turn. Only `update` and `end` apply, so a card and the model never start each
 *   other in a loop.
 */
export type CardEventOrigin = 'hand' | 'answer' | 'wake' | 'model'

/** The effects that call the model or the network. */
export type CardCall = 'ask' | 'fetch' | 'report'

/** A capability that a card uses at the moment it needs it. The owner allows each use, or allows it always. */
export type CardHeldKind = 'model' | 'network'

/** Whether a recipe can use a capability: it did not declare it, the owner allows each use, or the owner allows it always. */
export type CardCapability = 'missing' | 'ask' | 'allowed'

/** The part as the runtime reads it. */
export interface CardPartView {
  data: unknown
  state: unknown
  text: string
  wake?: ChatPartWake
}

/** A change of the part. A `wake` of null removes the wake that waits. */
export interface CardPartChange {
  state?: unknown
  text?: string
  ended?: true
  wake?: ChatPartWake | null
}

/** What the runtime of a part reaches outside it. The chat and a preview each give their own. */
export interface CardPartHost {
  /** The script of the part. Undefined when its card is gone, for example after the recipe was turned off. */
  script: () => Promise<{ script: CardScript, card?: string } | undefined>
  /** The part now. Undefined when the part takes no more events: it ended, a newer part of its kind came, or it is gone. */
  read: () => CardPartView | undefined
  write: (change: CardPartChange) => Promise<void>
  capability: (kind: CardHeldKind | 'files') => CardCapability
  /** Shows that a use waits for the owner, or hides it with undefined. */
  hold: (kind: CardHeldKind | undefined) => void
  allowAlways: (kind: CardHeldKind) => Promise<void>
  ask: (prompt: string, text: string, signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>
  fetch: (request: CardFetchRequest, signal: AbortSignal) => Promise<{ value: unknown } | { error: string }>
  report: (text: string) => void
}

/** The effects that the view of the part runs, because they need the hand of the owner in that view. */
export interface CardHandEffects {
  send?: string
  open?: { name: string, accept?: string }
  save?: { name: string, text: string, type?: string }
}

/** What an event did. */
export type CardDispatchResult
  = | { status: 'done', changed: boolean, text: string, hand?: CardHandEffects }
    | { status: 'problem', problem: string }

/**
 * The part that `partId` names in a stored reply, while it takes events: it did not end, and no newer part of its kind
 * came after it in the session. The latest part of a kind is the one that the model and the owner play on.
 *
 * @example
 * livePartOf(messages, 'reply-1', 'board')
 * // => { type: 'part', id: 'board', kind: 'recipe/user:a/board', ... }, or undefined after a newer board
 */
export function livePartOf(messages: readonly ChatHistoryItem[], messageId: string, partId: string): ChatSlicesPart | undefined {
  const index = messages.findIndex(message => message.id === messageId)
  const message = messages[index]
  if (message?.role !== 'assistant' || !message.slices)
    return undefined
  const position = message.slices.findIndex(slice => slice.type === 'part' && slice.id === partId)
  const part = message.slices[position]
  if (part?.type !== 'part' || part.ended)
    return undefined
  const newer = (slices: readonly unknown[] | undefined) => slices?.some(slice => (slice as ChatSlicesPart).type === 'part' && (slice as ChatSlicesPart).kind === part.kind)
  if (newer(message.slices.slice(position + 1)))
    return undefined
  for (const later of messages.slice(index + 1)) {
    if (later.role === 'assistant' && newer(later.slices))
      return undefined
  }
  return part
}

/** Each press of the owner allows one of each call in the events that follow from it. */
const PRESS_ALLOWS: readonly CardCall[] = ['ask', 'fetch', 'report']

/** A use that waits for the owner, with the calls that its press still allows. */
interface HeldUse {
  kind: CardHeldKind
  run: () => Promise<void>
  refuse: () => Promise<void>
}

/**
 * Runs the events of one part through its card script and applies their effects. One runtime lives for each part that
 * takes events, in the place that owns the part: the chat session for a part in the chat, and the preview for a part
 * in Settings. A view only draws the part and sends the events of the hand.
 *
 * A press of the owner allows one ask, one fetch, and one report in the events that follow from it, its answers and
 * its wakes. So a card calls the model or the network only as often as the owner presses, and never in a loop.
 *
 * The part keeps at most one wake and one use that waits for the owner. A new one replaces the old one. The wake is
 * stored in the part, so it fires again after a restart once the part shows. `dispose` stops the wake and the calls on
 * their way, and the part keeps what it stored.
 */
export class CardPartRuntime {
  private timer: ReturnType<typeof setTimeout> | undefined
  /** The time of the wake that the timer waits for. */
  private armedAt: number | undefined
  private held: HeldUse | undefined
  private calls = new AbortController()
  /** Events run one at a time, so each one reads the state that the one before it wrote. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly host: CardPartHost) {}

  /** Runs one event. A drag can pass the state that it draws now, so the event reads the state under the hand. */
  dispatch(event: CardEvent, origin: CardEventOrigin, options: { base?: { state: unknown, text: string }, allows?: readonly CardCall[] } = {}): Promise<CardDispatchResult> {
    const run = this.queue.then(() => this.run(event, origin, options.base, [...(options.allows ?? (origin === 'hand' ? PRESS_ALLOWS : []))]))
    this.queue = run.catch(() => {})
    return run
  }

  /** Arms the wake that the part stores, for example after a restart. A wake that is due fires now. */
  resume() {
    const wake = this.host.read()?.wake
    if (wake && this.armedAt !== wake.at)
      this.arm(wake)
  }

  /** The answer of the owner to a use that waits. */
  async decide(choice: 'once' | 'always' | 'deny') {
    const held = this.held
    this.held = undefined
    this.host.hold(undefined)
    if (!held)
      return
    if (choice === 'deny')
      return held.refuse()
    if (choice === 'always')
      await this.host.allowAlways(held.kind)
    return held.run()
  }

  dispose() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.armedAt = undefined
    this.calls.abort()
    this.calls = new AbortController()
    if (this.held)
      this.host.hold(undefined)
    this.held = undefined
  }

  private async run(event: CardEvent, origin: CardEventOrigin, base: { state: unknown, text: string } | undefined, allows: CardCall[]): Promise<CardDispatchResult> {
    const part = this.host.read()
    if (!part) {
      this.dispose()
      return { status: 'problem', problem: 'The card takes no more events: it ended, or a newer card of its kind came.' }
    }
    const loaded = await this.host.script()
    if (!loaded)
      return { status: 'problem', problem: 'The card of the part is not there now.' }
    const state = base ? base.state : part.state
    const outcome = loaded.script.explainOn(event, part.data, state, loaded.card)
    if ('problem' in outcome)
      return { status: 'problem', problem: outcome.problem }
    const effects: CardEffects = outcome.effects ?? {}
    // The state under the hand is stored at the end of a drag, also when the end itself changes nothing.
    const update = effects.update ?? (base && { state: base.state, text: base.text })
    const text = update?.text ?? part.text

    const change: CardPartChange = {}
    if (update) {
      change.state = update.state
      change.text = update.text
    }
    // A wake that fires leaves the part, unless the event asks for the next one.
    if (origin === 'wake')
      change.wake = null
    if (effects.end) {
      change.ended = true
      change.wake = null
    }
    else if (effects.wake && origin !== 'model') {
      change.wake = { at: Date.now() + effects.wake.after, name: effects.wake.name, value: effects.wake.value }
      if (allows.length)
        change.wake.allows = [...allows]
    }
    if (Object.keys(change).length)
      await this.host.write(change)

    // The end of an activity is the moment that a card reports most, so the report goes out before the part closes.
    if (origin !== 'model' && effects.report && this.take(allows, 'report'))
      this.host.report(effects.report)
    // An answer cannot reach a part that ended, so an ended part asks and fetches nothing.
    if (effects.end) {
      this.dispose()
      return { status: 'done', changed: true, text }
    }
    if (change.wake)
      this.arm(change.wake)
    else if (change.wake === null)
      this.disarm()

    if (origin !== 'model') {
      if (effects.ask && this.take(allows, 'ask'))
        this.use('model', () => this.ask(effects.ask!.prompt, text, allows))
      if (effects.fetch && this.take(allows, 'fetch'))
        this.use('network', () => this.fetch(effects.fetch!, allows), effects.fetch.name)
    }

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
    return { status: 'done', changed: Boolean(update) || Boolean(change.ended), text, hand: Object.keys(hand).length ? hand : undefined }
  }

  /** Takes one call from what the press allows. */
  private take(allows: CardCall[], call: CardCall) {
    const index = allows.indexOf(call)
    if (index < 0)
      return false
    allows.splice(index, 1)
    return true
  }

  /** Runs a use of a capability, or holds it for the owner. A recipe without the capability gets a refusal. */
  private use(kind: CardHeldKind, run: () => Promise<void>, refusedEvent = 'answer') {
    const refuse = async () => {
      await this.dispatch({ name: refusedEvent, value: { refused: true } }, 'answer')
    }
    const capability = this.host.capability(kind)
    if (capability === 'missing') {
      void refuse()
      return
    }
    if (capability === 'allowed') {
      void run()
      return
    }
    // A newer use replaces the one that waits, and the older one is refused, so its card does not wait forever.
    const replaced = this.held
    this.held = { kind, run, refuse }
    this.host.hold(kind)
    if (replaced)
      void replaced.refuse()
  }

  private async ask(prompt: string, text: string, allows: CardCall[]) {
    const signal = this.calls.signal
    const answer = await this.host.ask(prompt, text, signal)
    if (signal.aborted)
      return
    await this.dispatch({ name: 'answer', value: 'value' in answer ? answer.value : { error: answer.error } }, 'answer', { allows })
  }

  private async fetch(request: CardFetchRequest, allows: CardCall[]) {
    const signal = this.calls.signal
    const response = await this.host.fetch(request, signal)
    if (signal.aborted)
      return
    await this.dispatch({ name: request.name, value: 'value' in response ? response.value : { error: response.error } }, 'answer', { allows })
  }

  private arm(wake: ChatPartWake) {
    this.disarm()
    this.armedAt = wake.at
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.armedAt = undefined
      void this.dispatch({ name: wake.name, value: wake.value }, 'wake', { allows: wake.allows ?? [] })
    }, Math.max(0, wake.at - Date.now()))
  }

  private disarm() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.armedAt = undefined
  }
}
