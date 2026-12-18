import type { CardFetchRequest } from './script'

/**
 * The ledger of the timers of the cards: the one record of every timer, every question that waits for the owner, and
 * every piece of work that runs for a card. The chat keeps one ledger for each chat space in the database of the
 * profile, and changes it in one transaction for each change. A preview keeps one in its view. Both change it only with
 * the functions of this module, so the chat and a preview follow the same rules.
 */

/** The effects that call the model or the network. */
export type CardCall = 'ask' | 'fetch' | 'report'

/**
 * The capabilities that a card uses at the moment it needs them. The owner allows each use, or allows it always, so the
 * recipe editor shows a switch for these. Files need no switch, because the owner picks each file and saves each file.
 */
export const CARD_HELD_KINDS = ['model', 'network', 'timers'] as const

export type CardHeldKind = typeof CARD_HELD_KINDS[number]

/** Where a part of a recipe card sits in the chat. */
export interface CardPlace {
  sessionId: string
  messageId: string
  partId: string
  /** The kind of the part, which names its recipe and its card. */
  kind: string
}

/** A timer that a card set. Its event is `{ name, value }`, with the name of the timer. */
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
   * The chain of the timer. The timers that its events and their answers set keep it, and a timer that another event
   * sets starts a new one. A stop from outside the chain stops all of its timers, questions, and work.
   */
  chain?: string
  /** The calls that the press before it still allows. */
  allows?: CardCall[]
}

/**
 * Why a timer has no next time and waits for the owner to remove it. Its time was missed or its event failed, and the
 * card did not set it again, or its character was deleted. A change of the code of the recipe brings back a failed
 * timer, and the return of the character brings back its timers, each as a missed time.
 */
export type CardTimerStall = 'missed' | 'failed' | 'character'

/**
 * The part as the records of the ledger keep it: its data, its state and its text after each write, the character of
 * its chat, and the turn of its recipe. A new part of the card goes on from it when the part is gone.
 */
export interface CardPartSnapshot {
  data?: unknown
  state?: unknown
  text?: string
  characterId?: string
  enabledId?: string
}

/** A timer in the ledger, with its part. */
export interface CardTimerEntry extends CardTimer, CardPlace, CardPartSnapshot {
  name?: string
  /** The time that it missed last, until a time comes on time. */
  missed?: number
  stalled?: CardTimerStall
}

/** The timer that an event follows from: the event of the timer, and its answers and refusals. */
export interface CardSource {
  name: string
  /** The owner allowed the timer to come again. */
  repeats: boolean
  chain?: string
  /** The purpose of `timers` that the owner allowed. */
  purpose?: string
}

/** What a question runs when the owner allows it. */
export type CardUse
  = | { kind: 'timers', next: { name: string, timer: CardTimer } }
    | { kind: 'model', prompt: string, text: string, allows: CardCall[] }
    | { kind: 'network', request: CardFetchRequest, allows: CardCall[] }

/**
 * A use that waits for the owner. It keeps the purpose and the code that it shows, so an answer runs it only while the
 * recipe still gives both. The ledger keeps it across a restart and a change of context, so the owner answers it later.
 */
export interface CardQuestion extends CardPlace, CardPartSnapshot {
  /** Which question it is. An answer names it, so a second answer to it decides nothing. */
  id: string
  /** The event that the answer comes back as, which is the name of the timer for `timers`. */
  event: string
  purpose: string
  /** The SHA-256 of the module of the recipe when the card asked. */
  module: string
  from?: CardSource
  use: CardUse
  /** When the card asked. The questions of a part show one by one in this order. */
  askedAt: number
}

/**
 * Work that runs for a part: the event of a timer that fired, a call that waits for its answer, or a use that the owner
 * allowed in a question. The effects of the work set timers only while it is in the ledger. A stop of its chain, the
 * end of its part, or a recipe that turns off removes it, so a late answer sets nothing.
 */
export interface CardWork extends CardPlace {
  id: string
  kind: 'fire' | 'ask' | 'fetch' | 'answer'
  /** The event that the answer of a call comes back as. */
  event?: string
  from?: CardSource
  /** The time of the timer that fired, for `fire`. */
  at?: number
  /** The context that runs it. Work of a context that is gone gets no answer. */
  context: string
}

export interface CardLedger {
  /** The turn of the context that runs the timers. A context that starts takes the next turn, and the ledger takes no change of an older one. */
  epoch?: number
  entries: CardTimerEntry[]
  questions?: CardQuestion[]
  work?: CardWork[]
}

/** The key of a part in the runtimes, the ledger, and `held`. */
export function cardPlaceKey(place: Pick<CardPlace, 'sessionId' | 'messageId' | 'partId'>) {
  return `${place.sessionId}/${place.messageId}/${place.partId}`
}

/** The key of a timer: its part and its name. */
export function cardTimerKey(timer: Pick<CardTimerEntry, 'sessionId' | 'messageId' | 'partId' | 'name'>) {
  return JSON.stringify([timer.sessionId, timer.messageId, timer.partId, timer.name ?? ''])
}

/** The place of a record. */
export function placeOf(record: CardPlace): CardPlace {
  return { sessionId: record.sessionId, messageId: record.messageId, partId: record.partId, kind: record.kind }
}

/** The timer `name` as the events that follow from it name it. */
export function sourceOf(name: string, timer: CardTimer): CardSource {
  return { name, repeats: Boolean(timer.repeats), ...(timer.chain ? { chain: timer.chain } : {}), ...(timer.purpose !== undefined ? { purpose: timer.purpose } : {}) }
}

function inPart(place: CardPlace) {
  const key = cardPlaceKey(place)
  return (record: CardPlace) => cardPlaceKey(record) === key
}

/**
 * The chain of a question. A question about a next time has the chain of that time, also when a press set the timer
 * with `every` and no timer came before it.
 */
export function questionChain(question: CardQuestion) {
  return question.use.kind === 'timers' ? question.use.next.timer.chain : question.from?.chain
}

/**
 * The chain of the timer `name` of a part: the chain of its entry, or else of the work or the question that follows
 * from it, for a timer whose entry left after it fired.
 */
export function chainOfName(ledger: CardLedger, place: CardPlace, name: string) {
  const ofPart = inPart(place)
  const entry = ledger.entries.find(record => ofPart(record) && record.name === name)
  if (entry?.chain)
    return entry.chain
  const work = (ledger.work ?? []).findLast(record => ofPart(record) && record.from?.name === name && record.from.chain)
  if (work?.from?.chain)
    return work.from.chain
  const question = (ledger.questions ?? []).findLast(record => ofPart(record) && (record.from?.name === name || (record.use.kind === 'timers' && record.event === name)) && questionChain(record))
  return question && questionChain(question)
}

/** Whether the work `id` still runs. */
export function workAlive(ledger: CardLedger, id: string) {
  return (ledger.work ?? []).some(record => record.id === id)
}

/**
 * Removes every record of the chain `chain` of a part: its timers, its questions, and its work. It returns the names of
 * the timers that it removed, whose card hears their stop.
 */
export function removeChain(ledger: CardLedger, place: CardPlace, chain: string): string[] {
  const ofPart = inPart(place)
  const removed = ledger.entries.filter(record => ofPart(record) && record.chain === chain)
  ledger.entries = ledger.entries.filter(record => !removed.includes(record))
  ledger.questions = (ledger.questions ?? []).filter(record => !ofPart(record) || questionChain(record) !== chain)
  ledger.work = (ledger.work ?? []).filter(record => !ofPart(record) || record.from?.chain !== chain)
  return removed.flatMap(record => record.name !== undefined ? [record.name] : [])
}

/** Removes every record of a part, for a part that its card ended. */
export function removePart(ledger: CardLedger, place: CardPlace) {
  const ofPart = inPart(place)
  ledger.entries = ledger.entries.filter(record => !ofPart(record))
  ledger.questions = (ledger.questions ?? []).filter(record => !ofPart(record))
  ledger.work = (ledger.work ?? []).filter(record => !ofPart(record))
}

/**
 * A change of the timers of a part. `timers` sets a timer by name, or removes one with null. `stop` marks a removal as
 * the stop of the card, from the chain `from` of the event that stops. `ended` removes every record of the part.
 */
export interface CardTimersChange {
  timers?: Record<string, CardTimer | null>
  stop?: { from?: string }
  ended?: true
}

/**
 * Applies the change of the timers of an event of a part, and keeps `snapshot` on every record of the part. `sets`
 * says whether the event can set timers: an event of work that left the ledger sets none, because a stop of its chain
 * or of its part came first.
 *
 * A stop of the card from outside the chain of the stopped timer stops that chain. A stop from the chain itself leaves
 * it on, for example an alarm that stops itself and sets a snooze with the answer of its ask. A timer that the card
 * sets or stops takes the place of a question about a timer of its name. It returns the names of the other timers
 * that a chain stop removed, whose card hears their stop.
 */
export function applyTimers(ledger: CardLedger, place: CardPlace, change: CardTimersChange, snapshot: CardPartSnapshot, sets: boolean): string[] {
  if (change.ended) {
    removePart(ledger, place)
    return []
  }
  const ofPart = inPart(place)
  const stopped: string[] = []
  for (const [name, timer] of Object.entries(change.timers ?? {})) {
    const key = cardTimerKey({ ...place, name })
    const current = ledger.entries.find(record => cardTimerKey(record) === key)
    if (timer && !sets)
      continue
    // The chain is read before the questions about the name go, because a question can name the chain.
    const chain = !timer && change.stop ? (current?.chain ?? chainOfName(ledger, place, name)) : undefined
    ledger.questions = (ledger.questions ?? []).filter(record => !ofPart(record) || record.use.kind !== 'timers' || record.event !== name)
    if (timer) {
      const entry: CardTimerEntry = { ...placeOf(place), name, ...timer, ...snapshot, ...(current?.missed !== undefined ? { missed: current.missed } : {}) }
      ledger.entries = [...ledger.entries.filter(record => record !== current), entry]
      continue
    }
    ledger.entries = ledger.entries.filter(record => record !== current)
    if (chain && chain !== change.stop?.from)
      stopped.push(...removeChain(ledger, place, chain))
  }
  keepSnapshot(ledger, place, snapshot)
  return stopped
}

/** Keeps the snapshot of a part on its records. */
export function keepSnapshot(ledger: CardLedger, place: CardPlace, snapshot: CardPartSnapshot) {
  const ofPart = inPart(place)
  const { data, state, text } = snapshot
  const fields = { ...(data !== undefined ? { data } : {}), ...(state !== undefined ? { state } : {}), ...(text !== undefined ? { text } : {}) }
  ledger.entries = ledger.entries.map(record => ofPart(record) ? { ...record, ...fields } : record)
  ledger.questions = (ledger.questions ?? []).map(record => ofPart(record) ? { ...record, ...fields } : record)
}

/** Keeps a question. A newer question of the same kind and event of a part takes the place of an older one. */
export function addQuestion(ledger: CardLedger, question: CardQuestion) {
  const ofPart = inPart(question)
  ledger.questions = [
    ...(ledger.questions ?? []).filter(record => !ofPart(record) || record.use.kind !== question.use.kind || record.event !== question.event),
    question,
  ]
}

/** Takes the question `id` out of the ledger. Undefined when an answer or a stop took it already. */
export function takeQuestion(ledger: CardLedger, id: string) {
  const question = (ledger.questions ?? []).find(record => record.id === id)
  if (question)
    ledger.questions = (ledger.questions ?? []).filter(record => record !== question)
  return question
}

/**
 * Takes the question `id` out of the ledger for an answer of the owner. An answer that allows the use starts the work
 * `work` of the use, so a stop of the chain of the question before the use writes drops what it sets. It returns
 * undefined when an answer or a stop took the question already.
 */
export function answerQuestion(ledger: CardLedger, id: string, allows: boolean, work: string, context: string) {
  const question = takeQuestion(ledger, id)
  if (question && allows)
    ledger.work = [...(ledger.work ?? []), { id: work, ...placeOf(question), kind: 'answer', event: question.event, ...(question.from ? { from: question.from } : {}), context }]
  return question
}

/** The question that each part shows, by the key of its place: its first one. */
export function shownQuestions(ledger: CardLedger) {
  const shown = new Map<string, CardQuestion>()
  for (const question of [...(ledger.questions ?? [])].sort((a, b) => a.askedAt - b.askedAt)) {
    const key = cardPlaceKey(question)
    if (!shown.has(key))
      shown.set(key, question)
  }
  return shown
}

/** Moves every record of a part to a new part, for example when its chat was archived. */
export function movePart(ledger: CardLedger, from: CardPlace, to: CardPlace, characterId: string | undefined) {
  const ofPart = inPart(from)
  const place = { sessionId: to.sessionId, messageId: to.messageId, partId: to.partId }
  ledger.entries = ledger.entries.map(record => ofPart(record) ? { ...record, ...place, characterId } : record)
  ledger.questions = (ledger.questions ?? []).map(record => ofPart(record) ? { ...record, ...place, characterId } : record)
  ledger.work = (ledger.work ?? []).map(record => ofPart(record) ? { ...record, ...place } : record)
}
