import type { CardCall, CardLedger, CardPartSnapshot, CardPartWrite, CardPlace, CardQuestion, CardQuestionShows, CardStoreWrite, CardTimerEntry, CardTimerStall, CardUse } from './card-ledger'
import type { CardPartChange, CardPartRuntime } from './part-runtime'

import { nanoid } from 'nanoid'

import { addQuestion, answerQuestion, applyTimers, cardPlaceKey, cardTimerKey, dropQuestionsOf, endWork, keepPartWrite, newWork, placeOf, pruneBudgets, sourceOf, takeCall, workAlive } from './card-ledger'
import { CardTimerClock } from './card-timers'
import { timerEvent } from './part-runtime'

/**
 * The ledger of a scheduler. The chat gives its database with the turn of its context, and a preview a ledger in its
 * view. `transact` runs `run` in one transaction and gives back the ledger after it. It returns `stale` when the ledger
 * takes no more changes of this scheduler, because another context took a newer turn.
 */
export interface CardLedgerStore {
  read: () => Promise<CardLedger>
  /** Runs one transaction. `store` is the storage of a recipe that lands in it, while the turn holds. */
  transact: <T>(run: (ledger: CardLedger) => T, store?: CardStoreWrite) => Promise<{ result: T, ledger: CardLedger } | 'stale'>
}

/** The writes of an event that land with its change: the write of its part to the chat, and the storage of its recipe. */
export interface CardEventWrites {
  part?: CardPartWrite
  store?: CardStoreWrite
}

/** How the fire of a timer ended. `handed` leaves the timer for the context that runs the timers now. */
export type CardFireOutcome = 'done' | 'missed' | 'failed' | 'handed'

/** A timer whose name the ledger knows. Only these arm. */
export type CardNamedTimer = CardTimerEntry & { name: string }

/** What the chat and a preview do in their own way around the same rules. */
export interface CardSchedulerHost {
  /** The id of this context in the work of the ledger. */
  context: string
  /** The runtime of a part, or the one that runs the script on the work `run`. */
  runtime: (place: CardPlace, run?: string) => CardPartRuntime
  /** Whether a due timer fires: `fire`, `drop` for a timer that its recipe does not run any more, or why it stalls. */
  firable: (timer: CardNamedTimer) => 'fire' | 'drop' | CardTimerStall
  /**
   * The place of the part of a record now. The chat moves the records of a part that is gone to a new part, and gives
   * `unknown` while it cannot tell, for example while a session does not load, and `ended` for a part that its card ended.
   */
  placeOf: (record: CardTimerEntry) => Promise<CardPlace | 'unknown' | 'ended'>
  /** Ends a fire in the scheduler that runs the timers when the event ends. The chat routes it to that context. */
  endFire: (fire: string, outcome: CardFireOutcome) => Promise<void>
  /** Shows the ledger after each change, for example in the lists of timers and on the questions of the parts. */
  publish: (ledger: CardLedger) => void
  /** The ledger refused a change, because another context took a newer turn. */
  stale?: () => void
  /** A part that took an event, so its owner can drop a runtime that takes no more events. */
  settle?: (place: CardPlace) => void
}

/** Whether a timer has a time to fire. A stalled timer waits for the owner instead. */
function armable(timer: CardTimerEntry): timer is CardNamedTimer {
  return timer.name !== undefined && timer.stalled === undefined
}

/** What the uses of a change need from its context: what each question shows, and the context that runs the calls. */
export interface CardChangeUses {
  context: string
  shows?: CardQuestionShows
}

/**
 * Applies the change of an event of a part to a ledger and keeps `snapshot` on the records of the part: its timers, its
 * questions for the owner, the work of its calls, and its write `part`, which waits for the chat. They apply only while the work `work` of the event is in the
 * ledger. A scheduler applies it in its turn, and the chat applies a change of the part alone with it when no scheduler
 * runs, so an end drops the records of the part in both. It returns the members of the chains that a stop removed (see
 * `applyTimers`), whether the timers of the part changed, a question about a timer that waits for the owner included,
 * the uses whose questions it wrote (`waits`), and the work of each call, in order, or no work when the work of the
 * event left first.
 */
export function applyPartChange(ledger: CardLedger, place: CardPlace, change: CardPartChange, snapshot: CardPartSnapshot, work: string | undefined, uses: CardChangeUses, part?: CardPartWrite) {
  const alive = work === undefined || workAlive(ledger, work)
  const applied = applyTimers(ledger, place, change, snapshot, alive)
  const { stopped } = applied
  let timers = applied.changed
  // The write of the part waits here until the chat stored it, so a start completes a write that a quit cut off.
  if (part)
    keepPartWrite(ledger, part)
  const waits: Array<{ kind: CardUse['kind'], name: string }> = []
  if (!alive)
    return { stopped, works: [], timers, waits }
  for (const held of change.holds ?? []) {
    const shows = uses.shows?.[held.use.kind]
    if (!shows)
      continue
    addQuestion(ledger, { id: nanoid(), ...placeOf(place), ...snapshot, event: held.event, ...shows, ...(held.from ? { from: held.from } : {}), ...(held.run ? { run: held.run } : {}), use: held.use, askedAt: Date.now() })
    waits.push({ kind: held.use.kind, name: held.event })
    if (held.use.kind === 'timers')
      timers = true
  }
  const works = (change.calls ?? []).map((call) => {
    // The call runs at once, so a question of the same kind and event that waits for the owner goes. A script asks for
    // each use on its own, so its start answers no question.
    if (call.operation !== 'run')
      dropQuestionsOf(ledger, place, call.operation === 'ask' ? 'model' : 'network', call.event)
    const id = nanoid()
    ledger.work = [...(ledger.work ?? []), newWork(place, call.operation, { id, event: call.event, ...(call.from ? { from: call.from } : {}), ...(change.budget ? { budget: change.budget.id } : {}), context: uses.context })]
    return id
  })
  return { stopped, works, timers, waits }
}

/**
 * Runs the timers of a ledger: it arms a clock from the ledger after each change, fires each timer as work, ends the
 * fire, keeps the questions and the work of the calls, and runs the answers of the owner. The chat and a preview run
 * the same scheduler with their own `CardLedgerStore` and `CardSchedulerHost`, so a timer ends, stalls, and asks the same
 * way in both.
 *
 * A scheduler lives for one turn of the ledger. After `stop`, or when the ledger has a newer turn, each change returns
 * `stale`, and the owner of the scheduler starts a new one when it still runs the timers.
 */
export class CardTimerScheduler {
  private readonly clock = new CardTimerClock()
  /** The time that the clock waits for, by the key of each timer. */
  private readonly armed = new Map<string, number>()
  /**
   * The timers whose part is not known now, by key with their time, for example while a session does not load. They wait
   * for the next scheduler, so the clock does not fire them again at once.
   */
  private readonly waitingStart = new Map<string, number>()
  /**
   * The fires run one at a time, so two timers of a part that is gone move it to one new part. Each fire reads its timer
   * from the ledger when it runs, because the part writes its state there after the timer was armed.
   */
  private fires: Promise<void> = Promise.resolve()
  private stopped = false
  /**
   * Set by `start`. Before it, a change only writes the ledger: the clock arms nothing and the lists show nothing, so
   * the work of a start, for example the writes of parts that a quit cut off, runs no card.
   */
  private live = false

  constructor(private readonly ledger: CardLedgerStore, private readonly host: CardSchedulerHost) {}

  read() {
    return this.ledger.read()
  }

  /** Arms the clock and shows the ledger as it is now. */
  async start() {
    this.live = true
    return this.change(() => {})
  }

  /** Stops the clock. The fires that run end through `host.endFire`, and each change of this scheduler is `stale` from now on. */
  stop() {
    this.stopped = true
    this.clock.dispose()
    this.armed.clear()
  }

  /**
   * Runs `run` on the ledger in one transaction, then arms the clock and shows the ledger as it is after it. The
   * budgets that nothing names any more leave in the same transaction.
   */
  async change<T>(run: (ledger: CardLedger) => T, store?: CardStoreWrite): Promise<{ result: T } | 'stale'> {
    if (this.stopped)
      return 'stale'
    const ran = await this.ledger.transact((ledger) => {
      const result = run(ledger)
      pruneBudgets(ledger)
      return result
    }, store)
    if (ran === 'stale')
      this.host.stale?.()
    if (ran === 'stale' || this.stopped)
      return 'stale'
    this.follow(ran.ledger)
    return { result: ran.result }
  }

  /** Runs `task` after the fires that wait, for a change that must not run between the steps of a fire. */
  serial(task: () => Promise<void>) {
    this.fires = this.fires.then(task).catch(error => console.warn('[cards] A task of the timers failed:', error))
    return this.fires
  }

  /**
   * Applies the change of an event of a part in one transaction of the turn of this scheduler (see `applyPartChange`),
   * with the writes of the event.
   */
  async apply(place: CardPlace, change: CardPartChange, snapshot: CardPartSnapshot, work: string | undefined, uses: CardChangeUses, writes: CardEventWrites = {}) {
    const ran = await this.change(ledger => applyPartChange(ledger, place, change, snapshot, work, uses, writes.part), writes.store)
    return ran === 'stale' ? ran : ran.result
  }

  /** Ends a piece of work: a call after its answer ran, or a use that the owner allowed. */
  async end(work: string) {
    const ran = await this.change((ledger) => {
      endWork(ledger, work)
    })
    return ran === 'stale' ? ran : undefined
  }

  /** Takes one call from a budget. False when the budget does not allow it any more. */
  async take(budget: string, call: CardCall) {
    const ran = await this.change(ledger => takeCall(ledger, budget, call))
    return ran === 'stale' ? ran : ran.result
  }

  /**
   * The answer of the owner to the question `id`. The ledger gives the question once, so a second answer to it, for
   * example from another window, decides nothing. An answer runs the use only while `current` says that the recipe
   * still declares the capability with the purpose and the code that the question showed. Otherwise the card gets
   * `replaced`. The use runs as work, so a stop of its chain before it writes drops what it sets. `words` is what the
   * owner wrote with a no.
   */
  async decide(choice: 'once' | 'always' | 'deny', id: string, current: (question: CardQuestion) => Promise<boolean>, words?: string) {
    const answer = nanoid()
    const allows = choice !== 'deny'
    const ran = await this.change(ledger => answerQuestion(ledger, id, allows, answer, this.host.context))
    if (ran === 'stale')
      return ran
    const question = ran.result
    if (!question)
      return undefined
    const place = placeOf(question)
    try {
      await this.host.runtime(place, question.run).decide(question, choice, allows && await current(question), allows ? answer : undefined, words)
    }
    finally {
      if (allows)
        await this.end(answer)
      this.host.settle?.(place)
    }
    return undefined
  }

  /**
   * Fires again the stalled timers that `test` picks, because the cause of the stall is gone. Each fires once as a
   * missed time, so its card sets the next time and calls nothing. A cause that holds again stalls it again.
   */
  recover(test: (timer: CardTimerEntry) => boolean) {
    // One timer at a time: a fire can move the timers of its part, so the next one is read from the ledger again, by
    // what a move keeps. The chain tells apart two parts with the same name and time. A timer is tried once.
    const identity = (timer: CardTimerEntry) => JSON.stringify([timer.kind, timer.name, timer.at, timer.chain ?? cardTimerKey(timer)])
    return this.serial(async () => {
      const tried = new Set<string>()
      while (!this.stopped) {
        const next = (await this.ledger.read()).entries.find(entry => entry.stalled !== undefined && !tried.has(identity(entry)) && test(entry))
        if (!next)
          return
        tried.add(identity(next))
        const key = cardTimerKey(next)
        await this.change((ledger) => {
          ledger.entries = ledger.entries.map((entry) => {
            if (cardTimerKey(entry) !== key)
              return entry
            const { stalled: _, ...rest } = entry
            return rest
          })
        })
        await this.fire(key, true)
      }
    })
  }

  /**
   * Ends the fire `fire` of a timer. The card set the timer again when its entry has another time now. Only the entry
   * with the time that fired leaves or stalls, because the card can write a new time under its name while the fire
   * ends. A next time that waits for the owner stands for the timer, so the timer leaves then. A stop of the chain
   * removed the work and the timer, and the end changes nothing then. A fire that went to another context leaves its
   * timer, and the scheduler that runs the timers now fires it again. A failed timer keeps `failedOn`, the hash of the
   * code that it failed on.
   */
  async endFire(fire: string, outcome: CardFireOutcome, failedOn?: string) {
    const ran = await this.change((ledger) => {
      const work = (ledger.work ?? []).find(record => record.id === fire)
      ledger.work = (ledger.work ?? []).filter(record => record !== work)
      if (!work?.from || outcome === 'handed')
        return
      const { name, chain } = work.from
      const ofPart = (record: CardPlace) => cardPlaceKey(record) === cardPlaceKey(work)
      const fired = ledger.entries.find(record => ofPart(record) && record.name === name && record.at === work.at && record.stalled === undefined)
      if (!fired)
        return
      const asking = (ledger.questions ?? []).some(question => ofPart(question) && question.use.kind === 'timers' && (question.event === name || (question.from?.name === name && question.from.chain === chain)))
      ledger.entries = outcome === 'done' || asking
        ? ledger.entries.filter(record => record !== fired)
        : ledger.entries.map(record => record === fired ? { ...record, stalled: outcome, ...(outcome === 'failed' && failedOn ? { failedOn } : {}) } : record)
    })
    return ran === 'stale' ? ran : undefined
  }

  /** Arms the clock as the ledger is now, and shows the ledger. A timer whose fire runs has work and waits for its end. */
  private follow(ledger: CardLedger) {
    if (!this.live)
      return
    const firing = new Set((ledger.work ?? []).flatMap(work => work.operation === 'fire' && work.from ? [cardTimerKey({ ...work, name: work.from.name })] : []))
    const due = new Map(ledger.entries.filter(entry => armable(entry) && !firing.has(cardTimerKey(entry)) && this.waitingStart.get(cardTimerKey(entry)) !== entry.at).map(entry => [cardTimerKey(entry), entry.at] as const))
    for (const [key, at] of due) {
      if (this.armed.get(key) === at)
        continue
      this.armed.set(key, at)
      this.clock.arm(key, at, (missed) => {
        this.armed.delete(key)
        void this.serial(() => this.fire(key, missed))
      })
    }
    for (const key of this.armed.keys()) {
      if (!due.has(key)) {
        this.clock.disarm(key)
        this.armed.delete(key)
      }
    }
    this.host.publish(ledger)
  }

  /**
   * Fires a timer. Its fire is work in the ledger while its event runs, so a stop of its chain drops what the event
   * sets, and the event can set the next time under the same name. A card sets the next time of a timer that comes
   * again, so the card decides which days count.
   *
   * A timer that the card did not set again leaves after its event. It stays, stalled, when its time was missed or its
   * event failed, so the owner sees it in the list of timers. A missed time is not made up: its event carries `missed`
   * and spends no budget, and the card decides what the miss means. A script fails the same way on the same input, so a
   * failed event runs again only after a change of the code of its recipe, as a missed time.
   */
  private async fire(key: string, missed: boolean) {
    if (this.stopped)
      return
    const entry = (await this.ledger.read()).entries.find(record => cardTimerKey(record) === key)
    // A timer that moved to a new part, stopped, stalled, or was set to a later time while this fire waited has
    // nothing to fire under this key now.
    if (!entry || !armable(entry) || entry.at > Date.now())
      return
    const verdict = this.host.firable(entry)
    if (verdict !== 'fire') {
      await this.change((ledger) => {
        ledger.entries = verdict === 'drop'
          ? ledger.entries.filter(record => cardTimerKey(record) !== key)
          : ledger.entries.map(record => cardTimerKey(record) === key && record.at === entry.at ? { ...record, stalled: verdict } : record)
      })
      return
    }
    // The fire starts as work. A miss is recorded now, and a time on time clears the record of an older miss.
    const fire = nanoid()
    const started = await this.change((ledger) => {
      const current = ledger.entries.find(record => cardTimerKey(record) === key && record.at === entry.at)
      if (!current || !armable(current))
        return false
      ledger.entries = ledger.entries.map((record) => {
        if (record !== current)
          return record
        const { missed: _, ...rest } = record
        return missed ? { ...rest, missed: record.at } : rest
      })
      ledger.work = [...(ledger.work ?? []), newWork(current, 'fire', { id: fire, from: sourceOf(entry.name, current), at: current.at, context: this.host.context })]
      return true
    })
    if (started === 'stale' || !started.result)
      return
    // A part that cannot move now, for example when its new chat does not save, leaves the timer for the next start, as
    // an unknown part does, and the fire ends, so the timer is no work that runs.
    const place = await this.host.placeOf(entry).catch((error) => {
      console.warn('[cards] A timer found no part for its event:', error)
      return 'unknown' as const
    })
    if (this.stopped || place === 'unknown' || place === 'ended') {
      // The timer of a part that is not known now waits for the next scheduler. A part that ended dropped its timers.
      if (place === 'unknown')
        this.waitingStart.set(key, entry.at)
      await this.host.endFire(fire, 'handed')
      return
    }
    let outcome: CardFireOutcome
    try {
      const { event, options } = timerEvent(entry.name, entry, missed, fire)
      const result = await this.host.runtime(place).dispatch(event, 'wake', options)
      // An event that did not run because the timers went to another context runs there again.
      if (result.status === 'problem')
        outcome = this.stopped ? 'handed' : 'failed'
      else
        outcome = missed ? 'missed' : 'done'
    }
    catch (error) {
      console.warn('[cards] The event of a timer failed:', error)
      outcome = 'failed'
    }
    this.host.settle?.(place)
    await this.host.endFire(fire, outcome)
  }
}
