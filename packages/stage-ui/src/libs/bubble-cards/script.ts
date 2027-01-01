import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from 'quickjs-emscripten'

import type { Emotion } from '../../constants/emotions'

import { errorMessageFrom } from '@moeru/std'
import { addMilliseconds } from 'date-fns'
import { maxTime, millisecondsInSecond } from 'date-fns/constants'
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten'

import { EMOTION_VALUES } from '../../constants/emotions'
import { atWallTime, dateParts, LOCAL_SETTERS, localDate } from './card-dates'

/** An event that a part of a card sends to its script, for example a press on a cell of a Board. */
export interface CardEvent {
  name: string
  value?: unknown
  /**
   * For the event of a timer: the time that it missed, because the app did not run or the device slept then. The card
   * decides what a missed time means, for example to skip it and set the next one.
   */
  missed?: number
}

/**
 * The event of a card that a code word shows. `word` is a code word of the recipe with its slash, or an empty text for a
 * recipe without one. The chat, the check of a proposal, and the manual of a recipe all take the event from here.
 *
 * @example
 * startEventOf('/draw', 'a cat')
 * // => { name: 'start', value: { word: '/draw', text: 'a cat' } }
 */
export function startEventOf(word: string, text = ''): CardEvent {
  return { name: 'start', value: { word, text } }
}

/**
 * What a card script asks the chat to do after an event. One event can return any set of them. See "Every change of a
 * part goes through its card" in `docs/ai/adr/2026-12-15-bubble-cards.md`.
 */
export interface CardEffects {
  /** The new state of the part, and its text. Without a text, the part keeps the text that it has. */
  update?: { state: unknown, text?: string }
  /** The activity of the card is over. The part keeps its look and takes no more events. */
  end?: true
  /** A message for the owner, as if the owner wrote it. Only a press of the owner sends it. */
  send?: string
  /** A question for the character. The answer comes back as the event `name`, or `answer` without a name. */
  ask?: { prompt: string, name?: string }
  /** A line for the conversation, which the character answers in a new turn. */
  report?: string
  /** The character beside the chat shows `emotion`, one of the emotions of a reply. */
  act?: { emotion: Emotion }
  /**
   * A timer of the card, by `name`. It sends the event `{ name, value }`. `after` is a delay in milliseconds. `at` is a
   * time in milliseconds since the epoch, for example the next 8:00 that the script computes with `Date`. A new timer
   * of a name replaces the one that waits. `every` gives the words for a timer that comes again. `stop` removes the
   * timer of the name.
   */
  wake?: CardWake | { name: string, stop: true }
  /** A request to the network. The response comes back as the event `name`. */
  fetch?: CardFetchRequest
  /** A file that the owner picks. Its text comes back as the event `name`. Only a press of the owner opens it. */
  open?: { name: string, accept?: string }
  /**
   * A file that the card gives the owner to save, with a name from `fileName` or from the recipe. With a `name`, the
   * event `name` comes back once the file is given. Only a press of the owner saves it.
   */
  save?: { fileName?: string, text: string, type?: string, name?: string }
  /**
   * The new storage of the recipe, which replaces the old one: what outlives this part, for example a history or a
   * streak. Every card of the recipe reads it as `stored`, in every conversation. Only a module that declares
   * `storage` keeps it.
   */
  store?: { value: unknown }
  /** The scripts of the recipe that start or stop. See {@link CardRunEffect}. */
  run?: CardRunEffect[]
}

/**
 * Starts or stops a script of the recipe, an async function that the module exports in `runs`. Its end comes back as the
 * event `name:done`, with the value that it returned or `{ error }`. A start while a script of the name runs changes
 * nothing, and with `restart` it takes the place of that one. A script that the card stops or restarts sends no event.
 */
export type CardRunEffect = { name: string, value?: unknown, restart?: true } | { name: string, stop: true }

/** The scripts of a part that run now, by name. The host passes it to the card, so a card never keeps it itself. */
export type CardRunning = Readonly<Record<string, true>>

/** A part with no script that runs. */
export const NO_RUNNING: CardRunning = Object.freeze({})

/**
 * One thing that the character can do on a card for the owner, in the shape of a tool of a recipe. The model sends it
 * with `builtIn_cardEvent`, and `on` gets it as the event `name`.
 */
export interface CardAction {
  name: string
  /** One sentence for the model. */
  description: string
  /** The JSON Schema of the value. An action without it sends no value. */
  parameters?: Record<string, unknown>
  /** A value that the check of a recipe sends to `on`. */
  example?: unknown
}

/**
 * The event of an action as the model sends it. An action without parameters sends no value. The check of a recipe
 * sends each action in this shape.
 *
 * @example
 * actionEvent({ name: 'add' }, 1)
 * // => { name: 'add' }
 */
export function actionEvent(action: Pick<CardAction, 'name' | 'parameters'>, value: unknown): CardEvent {
  return { name: action.name, ...(action.parameters && value !== undefined ? { value } : {}) }
}

/** What a module declares about the storage of its recipe. A module without it keeps nothing beyond its parts. */
export interface CardStorageDeclaration {
  /** The shape of the stored value. A module raises it when the shape changes. */
  version: number
  /** Whether the module exports `storage.migrate(value, fromVersion)`, which turns a value of an older version into this one. */
  migrates: boolean
}

/** A request of a card to the network. */
export interface CardFetchRequest {
  url: string
  /** The event that gets the response. */
  name: string
  /** @default 'GET' */
  method?: 'GET' | 'POST'
  body?: string
  /** The content type of the body. */
  type?: string
  /** Why the host does not send this request. The card gets a refusal for it, so it never waits for an answer. */
  refused?: string
}

/**
 * A timer fires at least this late after the event that sets it. Each wake writes the part to the chat, which every
 * window stores and draws, so a timer that sets itself again ticks at most once a second, as a clock with seconds does.
 */
const WAKE_MIN_MS = millisecondsInSecond

/**
 * A timer that a card sets: its next time only. `every` marks a timer that comes again, in the words of the card, for
 * example "weekdays at 06:00" or "each birthday". The script sets the next time when the timer fires, so the card
 * decides which days count, and the host only shows these words.
 */
type CardWake = ({ after: number } | { at: number }) & { name: string, value?: unknown, every?: string }

/**
 * When a timer that a card sets comes, for an event at `now`: `after` milliseconds later, or at `at`, and no sooner than
 * the shortest wake after `now`. The runtime and the check of a recipe both read it, so the check fires a timer when
 * the runtime does.
 *
 * @example
 * wakeTimeOf({ name: 'tick', after: 0 }, 5_000)
 * // => 6_000
 */
export function wakeTimeOf(wake: CardWake, now: number): number {
  const target = 'at' in wake ? wake.at : addMilliseconds(now, wake.after).getTime()
  return Math.max(target, addMilliseconds(now, WAKE_MIN_MS).getTime())
}

/**
 * The storage of one recipe holds at most this much JSON, so a card that writes in a loop stops before it fills the
 * database of the device. A month of daily records of several numbers each takes a few kilobytes.
 */
const STORE_LIMIT_BYTES = 256 * 1024

/** A non-empty string, or undefined. */
function textOf(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** The effects that `on` can return. A key outside them drops. */
const EFFECT_KEYS = ['update', 'end', 'send', 'ask', 'report', 'act', 'wake', 'fetch', 'open', 'save', 'store', 'run'] as const satisfies ReadonlyArray<keyof CardEffects>

/**
 * Reads the return value of `on` into effects. A field of the wrong shape drops, and the others stay. A wake `after`
 * less than a second comes after a second. An emotion outside the emotions of a reply drops, and so does a key that
 * is no effect, also inside `update`. `notes` gets a line about each, so the check of a recipe can tell the model.
 *
 * @example
 * effectsOf({ update: { state: { n: 1 } }, wake: { name: 'tick' }, ask: 'Your move?' })
 * // => { update: { state: { n: 1 } }, ask: { prompt: 'Your move?' } }, as a wake without `at`, `after`, or `stop` drops
 */
export function effectsOf(value: unknown, notes: string[] = []): CardEffects | undefined {
  if (typeof value !== 'object' || value === null)
    return undefined
  const raw = value as Record<string, unknown>
  const effects: CardEffects = {}
  // A key that the host does not read drops without a sign, for example a timer that a card puts inside `update`, so the
  // notes name each one.
  const effectKeys: readonly string[] = EFFECT_KEYS
  for (const key of Object.keys(raw)) {
    if (!effectKeys.includes(key))
      notes.push(`\`on\` returned "${key}", which is no effect, so it drops. The effects are ${EFFECT_KEYS.join(', ')}.`)
  }
  const update = raw.update as { state?: unknown, text?: unknown } | undefined
  if (typeof update === 'object' && update !== null) {
    for (const key of Object.keys(update)) {
      if (key !== 'state' && key !== 'text')
        notes.push(`\`update\` takes only state and text, so "${key}" inside it drops.${effectKeys.includes(key) ? ` Return ${key} beside update.` : ''}`)
    }
  }
  if (typeof update === 'object' && update !== null && 'state' in update)
    effects.update = { state: update.state, ...(typeof update.text === 'string' ? { text: update.text } : {}) }
  if (raw.end === true)
    effects.end = true
  if (textOf(raw.send))
    effects.send = raw.send as string
  const ask = raw.ask as { prompt?: unknown, name?: unknown } | string | undefined
  if (textOf(ask))
    effects.ask = { prompt: ask as string }
  else if (typeof ask === 'object' && ask !== null && textOf(ask.prompt))
    effects.ask = { prompt: ask.prompt as string, ...(textOf(ask.name) ? { name: ask.name as string } : {}) }
  if (textOf(raw.report))
    effects.report = raw.report as string
  const act = raw.act as { emotion?: unknown } | undefined
  if (typeof act === 'object' && act !== null) {
    const emotion = EMOTION_VALUES.find(value => value === act.emotion)
    if (emotion)
      effects.act = { emotion }
    else if (act.emotion !== undefined)
      notes.push(`The emotion ${JSON.stringify(act.emotion)} drops. Use one of ${EMOTION_VALUES.join(', ')}.`)
  }
  // Only `run` takes a list, and `store` keeps any value. A list of another effect drops as a whole, and the card then waits
  // for something that never comes.
  for (const key of EFFECT_KEYS) {
    if (key !== 'run' && key !== 'store' && Array.isArray(raw[key]))
      notes.push(`\`${key}\` takes one object, so the list drops.`)
  }
  const wake = raw.wake as { after?: unknown, at?: unknown, name?: unknown, value?: unknown, every?: unknown, stop?: unknown } | undefined
  if (typeof wake === 'object' && wake !== null && textOf(wake.name)) {
    const name = wake.name as string
    const every = textOf(wake.every)
    const timer = { name, value: wake.value, ...(every ? { every } : {}) }
    // A time past the last time that a Date holds draws as an invalid date and fires at once, so it drops.
    const at = typeof wake.at === 'number' ? wake.at : typeof wake.after === 'number' ? addMilliseconds(Date.now(), wake.after).getTime() : Number.NaN
    if (wake.stop === true)
      effects.wake = { name, stop: true }
    else if (!Number.isFinite(at) || at > maxTime)
      notes.push(`The wake "${name}" drops: give \`at\` in milliseconds since the epoch, or \`after\` in milliseconds, within the dates that \`Date\` holds.`)
    else if (typeof wake.at === 'number')
      effects.wake = { at: wake.at, ...timer }
    else if (typeof wake.after === 'number')
      effects.wake = { after: wake.after, ...timer }
  }
  const request = raw.fetch as Partial<Record<keyof CardFetchRequest, unknown>> | undefined
  if (typeof request === 'object' && request !== null && textOf(request.url) && textOf(request.name)) {
    const name = request.name as string
    // A method in any letter case counts, and a body of null is no body.
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : request.method ?? undefined
    const body = request.body ?? undefined
    // The host sends only these requests. Another one gets a note and a refusal instead of a request that the card did
    // not make, so the card hears that it does not run.
    let refused: string | undefined
    if (method !== undefined && method !== 'GET' && method !== 'POST')
      refused = `The fetch "${name}" does not run: \`method\` is "GET" or "POST".`
    else if (body !== undefined && (typeof body !== 'string' || method !== 'POST'))
      refused = `The fetch "${name}" does not run: \`body\` is text that only a POST sends. For JSON, give the text of \`JSON.stringify\` and the type "application/json".`
    if (refused)
      notes.push(refused)
    effects.fetch = { url: request.url as string, name, method: method === 'POST' ? 'POST' : 'GET', body: body as string | undefined, type: textOf(request.type) as string | undefined, ...(refused ? { refused } : {}) }
  }
  const open = raw.open as { name?: unknown, accept?: unknown } | undefined
  if (typeof open === 'object' && open !== null && textOf(open.name))
    effects.open = { name: open.name as string, accept: textOf(open.accept) as string | undefined }
  if ('store' in raw) {
    const size = new TextEncoder().encode(JSON.stringify(raw.store ?? null)).length
    if (size > STORE_LIMIT_BYTES)
      notes.push(`The store of ${size} bytes drops: the storage of a recipe holds at most ${STORE_LIMIT_BYTES} bytes. Keep less.`)
    else
      effects.store = { value: raw.store ?? null }
  }
  if (raw.run !== undefined) {
    const runs = [raw.run].flat().flatMap((entry: unknown): CardRunEffect[] => {
      const run = entry as { name?: unknown, value?: unknown, restart?: unknown, stop?: unknown } | null
      if (typeof run !== 'object' || run === null || !textOf(run.name)) {
        notes.push(`The run ${JSON.stringify(entry)} drops: give the \`name\` of a function in \`runs\`.`)
        return []
      }
      const name = run.name as string
      return [run.stop === true ? { name, stop: true } : { name, value: run.value, ...(run.restart === true ? { restart: true as const } : {}) }]
    })
    if (runs.length)
      effects.run = runs
  }
  const save = raw.save as { fileName?: unknown, text?: unknown, type?: unknown, name?: unknown } | undefined
  if (typeof save === 'object' && save !== null && typeof save.text === 'string') {
    effects.save = {
      text: save.text,
      ...(textOf(save.fileName) ? { fileName: save.fileName as string } : {}),
      ...(textOf(save.type) ? { type: save.type as string } : {}),
      ...(textOf(save.name) ? { name: save.name as string } : {}),
    }
  }
  return Object.keys(effects).length ? effects : undefined
}

/** What a call into a script gives: the value as JSON, the error that it threw, or that the export is missing. */
type CallOutcome = { value: unknown } | { error: string } | { missing: true }

/**
 * A call into a card script runs while the chat draws or answers a press, so a script that loops must not freeze the
 * chat. A call that takes longer stops, and the card shows the text of its part.
 */
const CALL_BUDGET_MS = 100

/**
 * One card draws one part. The limit stops a script that allocates without end before it takes the memory of the app.
 */
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024

/**
 * The helpers that every card script has. `h(tag, props, ...children)` makes one element for `view`. `dates` reads the
 * date of a moment in a time zone or a calendar, and the moment of a time in a time zone, which QuickJS cannot without
 * `Intl`: `dates.parts(at, { timeZone, calendar })` and `dates.at({ year, month, day, hour, minute }, timeZone)`. A
 * `Date` built from local fields, and each local setter, also asks the host (see `localDate`). All of them only
 * compute, so they give the script no reach outside. The host function of `dates` leaves the global scope.
 *
 * `Date.now()`, `new Date()`, and `Date()` read one clock. The check of a recipe moves it to the time of a timer with
 * `__airiClock`, so a script that keeps `Date.now` in a variable at the top of its module reads the same time.
 */
const PRELUDE = `globalThis.h = (tag, props, ...children) => ({
  tag,
  props: props ?? {},
  children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false && child !== true && child !== ''),
})
;(() => {
  const call = globalThis.__dates
  delete globalThis.__dates
  const run = (kind, input) => {
    const result = JSON.parse(call(kind, JSON.stringify(input)))
    if ('error' in result)
      throw new RangeError(result.error)
    return result.value
  }
  globalThis.dates = Object.freeze({
    parts: (at, options) => run('parts', { ...(options ?? {}), at }),
    at: (wall, timeZone) => run('at', { wall, timeZone }),
  })
  const Real = Date
  const local = (request) => {
    const value = run('local', request)
    return value === null ? Number.NaN : value
  }
  const numbers = values => values.map(value => String(Number(value)))
  let shift = 0
  Object.defineProperty(globalThis, '__airiClock', { value: (ms) => { shift = ms } })
  const now = () => Real.now() + shift
  // A function, not a class, because a script can call \`Date()\` without \`new\` for the text of now.
  function LocalDate(...args) {
    if (!new.target)
      return new Real(now()).toString()
    if (args.length === 0)
      return new Real(now())
    return args.length >= 2 ? new Real(local({ args: numbers(args) })) : new Real(...args)
  }
  LocalDate.prototype = Real.prototype
  LocalDate.now = now
  LocalDate.parse = Real.parse
  LocalDate.UTC = Real.UTC
  for (const name of ${JSON.stringify(LOCAL_SETTERS)}) {
    Real.prototype[name] = function (...values) {
      return this.setTime(local({ at: String(this.getTime()), method: name, args: numbers(values) }))
    }
  }
  globalThis.Date = LocalDate
})()`

/** Gives the prelude the host function of `dates`. It takes JSON text and returns `{ value }` or `{ error }` as JSON text. */
function installDates(context: QuickJSContext) {
  const call = context.newFunction('__dates', (kind, input) => {
    try {
      const request = JSON.parse(context.getString(input))
      // A moment that is no number, for example `NaN`, arrives as `null` and fails the check of `dateParts`.
      const name = context.getString(kind)
      let value: number | ReturnType<typeof dateParts>
      if (name === 'parts')
        value = dateParts(request.at, request)
      else if (name === 'at')
        value = atWallTime(request.wall, request.timeZone)
      else
        value = localDate(request)
      // JSON has no `NaN`, so an invalid moment goes back as `null`, which the prelude reads as `NaN`.
      return context.newString(JSON.stringify({ value }))
    }
    catch (error) {
      return context.newString(JSON.stringify({ error: errorMessageFrom(error) ?? 'The date failed.' }))
    }
  })
  context.setProp(context.global, '__dates', call)
  call.dispose()
}

/** The code before the place of a syntax error, because a model finds a text and not the column of a long line. */
function excerptOf(source: string, thrown: unknown) {
  const [, line, column] = /:(\d+):(\d+)/.exec((thrown as { stack?: string } | null)?.stack ?? '') ?? []
  const text = source.split('\n')[Number(line) - 1]?.slice(0, Number(column)).slice(-80).trim()
  return text ? ` after \`${text}\`` : ''
}

/**
 * The message of an error that a module threw, with its place in the module, so the character can find the line.
 *
 * @example
 * describeScriptError({ name: 'SyntaxError', message: "expecting '}'", stack: '    at recipe-check.js:12\n' })
 * // => "SyntaxError: expecting '}' (at recipe-check.js:12)"
 */
export function describeScriptError(thrown: unknown) {
  if (typeof thrown !== 'object' || thrown === null || !('message' in thrown))
    return String(thrown)
  const { name, message, stack } = thrown as { name?: string, message: string, stack?: string }
  // The frames of the code that AIRI runs around a module say nothing about the module.
  const place = stack?.split('\n').map(line => line.trim()).find(line => /:\d+/.test(line) && !/\b(?:starter|prelude)\.js/.test(line))
  return `${name && name !== 'Error' ? `${name}: ` : ''}${message}${place ? ` (${place})` : ''}`
}

/**
 * Evaluates a module in `context` and gives its exports. The clock of the script reads `clockShiftMs` ahead from the
 * start of the module. A module without top-level await settles at once, and its jobs run here.
 *
 * @throws {Error} When the module does not evaluate.
 */
export function evaluateModule(runtime: QuickJSRuntime, context: QuickJSContext, source: string, name: string, clockShiftMs = 0): QuickJSHandle {
  installDates(context)
  context.unwrapResult(context.evalCode(PRELUDE, 'prelude.js')).dispose()
  if (clockShiftMs)
    context.unwrapResult(context.evalCode(`globalThis.__airiClock(${clockShiftMs})`, 'clock.js')).dispose()
  const result = context.evalCode(source, name, { type: 'module' })
  // A module that does not parse gives its error here, before it runs.
  if (result.error) {
    const thrown: unknown = result.error.consume(error => context.dump(error))
    throw new Error(`${describeScriptError(thrown)}${excerptOf(source, thrown)}`)
  }
  const evaluated = result.value
  runtime.executePendingJobs()
  const state = context.getPromiseState(evaluated)
  if (state.type === 'rejected') {
    // The runtime refuses to dispose while a handle lives, so the error goes before the throw.
    const reason = state.error.consume(error => context.dump(error))
    evaluated.dispose()
    throw new Error(`The card script ${name} failed to load: ${describeScriptError(reason)}`)
  }
  if (state.type === 'pending') {
    evaluated.dispose()
    throw new Error(`The card script ${name} did not finish loading.`)
  }
  // A settled promise gives its value as a new handle, so the promise itself goes. A module that is no promise is its own
  // exports.
  if (!state.notAPromise)
    evaluated.dispose()
  return state.value
}

/** Walks the keys of a path from `exports` and reads the value there with `use`. A step on no object reads undefined. */
function at<T>(context: QuickJSContext, exports: QuickJSHandle, path: readonly string[], use: (handle: QuickJSHandle) => T): T {
  // `context.undefined` is static, so disposing it does nothing.
  let handle: QuickJSHandle = exports.dup()
  try {
    for (const key of path) {
      const next: QuickJSHandle = context.typeof(handle) === 'object' ? context.getProp(handle, key) : context.undefined
      handle.dispose()
      handle = next
    }
    return use(handle)
  }
  finally {
    handle.dispose()
  }
}

/**
 * Loads a module and gives the JavaScript type of one export. Nothing of the host is in reach of the module.
 *
 * @throws {Error} When the module does not evaluate.
 */
export async function exportTypeOf(source: string, file: string, name: string): Promise<string> {
  const quickjs = await getQuickJS()
  const runtime = quickjs.newRuntime()
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES)
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + CALL_BUDGET_MS))
  const context = runtime.newContext()
  try {
    return evaluateModule(runtime, context, source, file).consume(exports => at(context, exports, [name], handle => context.typeof(handle)))
  }
  finally {
    context.dispose()
    runtime.dispose()
  }
}

/**
 * A card script that runs in its own QuickJS runtime. A card exports `view(data, state)`, which returns the elements of
 * the card (see `card-node.ts`), and can export `on(event, data, state)`, which returns an effect, and
 * `actions(data, state, stored)`, which lists what the character can do on it. A module exports one card at its top, or
 * several cards by name in `cards`, as the module of a recipe does. The script keeps nothing between calls: the
 * producer made `data`, the card writes `state` back to its part, and the recipe keeps `stored`. Each call evaluates the
 * module again in a new context, so a variable at the top of the module starts again on every call.
 *
 * The runtime reaches nothing outside it. Its one host function computes dates for `dates` and reads no data. A host
 * function that reaches outside is a permission, which the owner grants.
 *
 * The runtime lives until `dispose`. The table withdraws the card first, so no part draws with a disposed script.
 */
export class CardScript {
  private constructor(
    private readonly runtime: QuickJSRuntime,
    /** The context of the first evaluation. It answers the reads of exported values and runs no function. */
    private readonly context: QuickJSContext,
    private readonly exports: QuickJSHandle,
    private readonly source: string,
    private readonly name: string,
    private readonly mayRun: () => boolean,
  ) {}

  /**
   * The last view, until the current microtask ends. One render asks for the same view twice: the card table asks whether
   * the script draws the part, and the card then draws it. Each call evaluates the module again, so the second one reads
   * the first. A later render, for example on a tick of the clock, calls the script again.
   */
  private lastView: { input: string, value: unknown } | undefined

  /** How far ahead of the real time the clock of the calls reads, while `atTime` runs. */
  private clockShiftMs = 0

  /**
   * Evaluates the module source of a card script. `mayRun` answers right before this evaluation and before the one of each
   * call, with no await between. So a block that comes during a load or a later wait stops the script, whoever holds it.
   *
   * @throws {Error} When `mayRun` refuses, when the module does not evaluate, or when it exports none of `view`, `cards`,
   * and `tools`.
   */
  static async load(source: string, name: string, mayRun: () => boolean): Promise<CardScript> {
    const quickjs = await getQuickJS()
    if (!mayRun())
      throw new Error(`The recipe of the module ${name} stopped before its code ran.`)
    const runtime = quickjs.newRuntime()
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES)
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + CALL_BUDGET_MS))
    const context = runtime.newContext()
    try {
      const exports = evaluateModule(runtime, context, source, name)
      const hasView = context.getProp(exports, 'view').consume(view => context.typeof(view)) === 'function'
      const hasCards = context.getProp(exports, 'cards').consume(cards => context.typeof(cards)) === 'object'
      const hasTools = context.getProp(exports, 'tools').consume(tools => context.typeof(tools)) === 'object'
      if (!hasView && !hasCards && !hasTools) {
        exports.dispose()
        throw new Error(`The module ${name} exports no view function, no cards, and no tools.`)
      }
      return new CardScript(runtime, context, exports, source, name, mayRun)
    }
    catch (error) {
      context.dispose()
      runtime.dispose()
      throw error
    }
  }

  /**
   * What `view` returns for this part, as JSON, or `undefined` when the script fails. `readCardNode` reads it.
   *
   * @param data What the producer of the part made.
   * @param state What the card wrote back, or `undefined` before its first update.
   * @param card The name of the card in `cards`.
   * @param stored The storage of the recipe, for a module that declares one.
   * @param running The scripts of the part that run now.
   * @default card the card at the top of the module
   * @default stored null
   * @default running none
   */
  view(data: unknown, state: unknown, card?: string, stored: unknown = null, running: CardRunning = NO_RUNNING): unknown {
    const input = JSON.stringify([data ?? null, state ?? null, card ?? null, stored ?? null, running])
    if (this.lastView?.input !== input) {
      const outcome = this.invoke(card ? ['cards', card, 'view'] : ['view'], [data, state, stored, running])
      this.lastView = { input, value: 'value' in outcome ? outcome.value : undefined }
      queueMicrotask(() => this.lastView = undefined)
    }
    return this.lastView!.value
  }

  /**
   * Reads a value that the module exports, as JSON, for example the description of a tool. A function reads as
   * `undefined`.
   *
   * @param path The keys from the exports, for example `['tools', 'rules', 'description']`.
   */
  read(path: readonly string[]): unknown {
    return this.at(path, handle => this.context.typeof(handle) === 'function' ? undefined : this.context.dump(handle))
  }

  /** The JavaScript type of a value that the module exports, for example `function` for the `run` of a tool. */
  typeOf(path: readonly string[]): string {
    return this.at(path, handle => this.context.typeof(handle))
  }

  /** The source text of a function that the module exports. The character reads it when a step of the script needs code. */
  sourceOf(path: readonly string[]): string {
    return this.at(path, handle => this.context.getString(handle))
  }

  /** Reads the value at a path from the exports of the first evaluation with `use`. */
  private at<T>(path: readonly string[], use: (handle: QuickJSHandle) => T): T {
    return at(this.context, this.exports, path, use)
  }

  /** The names under an export that is an object, for example the tools of a module. */
  keys(path: readonly string[]): string[] {
    const value = this.read(path)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.keys(value) : []
  }

  /**
   * Calls a function of the module with one JSON input, for example a tool of a recipe.
   */
  run(path: readonly string[], input: unknown, stored: unknown = null): { value: unknown } | { error: string } {
    const outcome = this.invoke(path, [input, stored])
    if ('missing' in outcome)
      return { error: `The module has no function at ${path.join('.')}.` }
    return outcome
  }

  /**
   * Explains what `view` makes for this part: what it returned, or the problem that keeps it from returning. The check
   * of a recipe reads it, so the model learns why a card does not draw.
   *
   * @param data What the producer of the part made.
   * @param state What the card wrote back, or `undefined` before its first update.
   * @param card The name of the card in `cards`.
   * @param stored The storage of the recipe, for a module that declares one.
   * @param running The scripts of the part that run now.
   * @default card the card at the top of the module
   * @default stored null
   * @default running none
   */
  explainView(data: unknown, state: unknown, card?: string, stored: unknown = null, running: CardRunning = NO_RUNNING): { value: unknown } | { problem: string } {
    const path = card ? ['cards', card, 'view'] : ['view']
    const outcome = this.invoke(path, [data, state, stored, running])
    if ('missing' in outcome) {
      if (!card)
        return { problem: 'The module exports no `view` function.' }
      const names = this.cardNames()
      return { problem: names.length ? `The module has no \`cards["${card}"].view\`. Its cards are: ${names.join(', ')}. Name the card in \`cards\` as in the recipe.` : 'The module exports no `cards` object.' }
    }
    if ('error' in outcome)
      return { problem: `\`view\` threw: ${outcome.error}` }
    return { value: outcome.value }
  }

  /**
   * Runs `run` with the clock of the script at `at`: `Date.now()`, `new Date()`, and `Date()` read `at` plus the time
   * that passes. The check of a recipe reads the event of a timer at the time that the timer fires, because a card that
   * computes its next time from `Date.now()` sets it again only then. The clock goes back after `run`.
   */
  atTime<T>(at: number, run: () => T): T {
    this.clockShiftMs = Math.round(at - Date.now())
    try {
      return run()
    }
    finally {
      this.clockShiftMs = 0
    }
  }

  /**
   * Explains what `on` does with an event: the effects, or the problem when it throws. The check of a recipe sends it the
   * events that the elements of a card name, so a card that breaks at the first press never reaches the owner. `notes`
   * say what the host changed in the effects, and the check reports them too.
   */
  explainOn(event: CardEvent, data: unknown, state: unknown, card?: string, stored: unknown = null, running: CardRunning = NO_RUNNING): { problem: string } | { effects?: CardEffects, notes: string[] } {
    const outcome = this.invoke(card ? ['cards', card, 'on'] : ['on'], [event, data, state, stored, running])
    if ('error' in outcome)
      return { problem: `\`on\` threw on the event "${event.name}" ${JSON.stringify(event.value)}: ${outcome.error}` }
    const notes: string[] = []
    const effects = 'value' in outcome ? effectsOf(outcome.value, notes) : undefined
    // A recipe keeps a storage only when its code asks for one, so a card that needs none costs nothing.
    if (effects?.store && !this.storage()) {
      notes.push(`\`on\` returns store on the event "${event.name}", but the module declares no storage. Export \`storage = { version: 1 }\` to keep a value beyond the part, or keep it in \`update.state\`.`)
      delete effects.store
    }
    return { effects, notes }
  }

  /**
   * What `actions` lists for this part: the things that the character can do on the card now. A card without `actions`
   * lists none, and the model reads its events from the module. `notes` name each entry that drops, and the check of a
   * recipe reports them.
   */
  explainActions(data: unknown, state: unknown, card?: string, stored: unknown = null, running: CardRunning = NO_RUNNING): { actions: CardAction[], notes: string[] } | { problem: string } {
    const outcome = this.invoke(card ? ['cards', card, 'actions'] : ['actions'], [data, state, stored, running])
    if ('missing' in outcome)
      return { actions: [], notes: [] }
    if ('error' in outcome)
      return { problem: `\`actions\` threw: ${outcome.error}` }
    if (!Array.isArray(outcome.value))
      return { problem: '`actions` returns no list. Return a list of { name, description, parameters, example }.' }
    const actions: CardAction[] = []
    const notes: string[] = []
    for (const entry of outcome.value as unknown[]) {
      const raw = entry as Partial<Record<keyof CardAction, unknown>> | null
      if (typeof raw !== 'object' || raw === null || !textOf(raw.name) || !textOf(raw.description)) {
        notes.push(`The action ${JSON.stringify(entry)} drops: an action needs a name and a description.`)
        continue
      }
      actions.push({
        name: raw.name as string,
        description: raw.description as string,
        ...(typeof raw.parameters === 'object' && raw.parameters !== null ? { parameters: raw.parameters as Record<string, unknown> } : {}),
        ...('example' in raw ? { example: raw.example } : {}),
      })
    }
    return { actions, notes }
  }

  /**
   * The part that a code word of the recipe shows, with the event `start`. Undefined for a module that exports no `start`,
   * whose code words go to the character.
   */
  start(): { card: string, data: unknown, text: string } | undefined {
    const start = this.read(['start']) as { card?: unknown, data?: unknown, text?: unknown } | null | undefined
    if (typeof start !== 'object' || start === null || !textOf(start.card))
      return undefined
    return { card: start.card as string, data: start.data ?? {}, text: textOf(start.text) ? start.text as string : '' }
  }

  /** The storage that the module declares, or `undefined` for a module that keeps nothing beyond its parts. */
  storage(): CardStorageDeclaration | undefined {
    const version = this.read(['storage', 'version'])
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1)
      return undefined
    return { version, migrates: this.typeOf(['storage', 'migrate']) === 'function' }
  }

  /** Turns a stored value of an older version into the version of this module, with `storage.migrate`. */
  migrate(value: unknown, fromVersion: number): { value: unknown } | { error: string } {
    const outcome = this.invoke(['storage', 'migrate'], [value, fromVersion])
    return 'missing' in outcome ? { error: 'The module has no storage.migrate.' } : outcome
  }

  dispose() {
    this.exports.dispose()
    this.context.dispose()
    this.runtime.dispose()
  }

  /** The names in `cards` of the module. */
  private cardNames(): string[] {
    const cards = this.context.getProp(this.exports, 'cards')
    try {
      if (this.context.typeof(cards) !== 'object')
        return []
      const keys = this.context.getProp(this.context.global, 'Object').consume(object => this.context.getProp(object, 'keys'))
      const result = this.context.callFunction(keys, this.context.undefined, cards)
      keys.dispose()
      if (result.error) {
        result.error.dispose()
        return []
      }
      const names = result.value.consume(value => this.context.dump(value))
      return Array.isArray(names) ? names.map(String) : []
    }
    finally {
      cards.dispose()
    }
  }

  /**
   * Calls an export with JSON arguments, within the time budget of a call. The call runs in a new context with a new
   * evaluation of the module, which goes when the call ends.
   */
  private invoke(path: readonly string[], args: unknown[]): CallOutcome {
    if (!this.mayRun())
      return { error: `The recipe of the module ${this.name} stopped, so its code does not run.` }
    this.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + CALL_BUDGET_MS))
    const context = this.runtime.newContext()
    let exports: QuickJSHandle | undefined
    try {
      exports = evaluateModule(this.runtime, context, this.source, this.name, this.clockShiftMs)
      return at<CallOutcome>(context, exports, path, (fn) => {
        if (context.typeof(fn) !== 'function')
          return { missing: true }
        const parse = context.getProp(context.global, 'JSON').consume(json => context.getProp(json, 'parse'))
        const handles: QuickJSHandle[] = []
        try {
          // The arguments cross as JSON text, and the script parses them into its own values.
          for (const arg of args) {
            const parsed = context.newString(JSON.stringify(arg ?? null)).consume(text => context.callFunction(parse, context.undefined, text))
            if (parsed.error) {
              parsed.error.dispose()
              return { error: 'an argument did not cross into the script' }
            }
            handles.push(parsed.value)
          }
          const result = context.callFunction(fn, context.undefined, ...handles)
          if (result.error) {
            const error = result.error.consume(value => context.dump(value))
            return { error: typeof error === 'object' && error && 'message' in error ? String(error.message) : String(error) }
          }
          return { value: result.value.consume(value => context.dump(value)) }
        }
        finally {
          handles.forEach(handle => handle.dispose())
          parse.dispose()
        }
      })
    }
    catch (error) {
      // The module evaluated once at load, so a failure here is the time budget or the memory limit of this call.
      return { error: errorMessageFrom(error) ?? 'The module did not evaluate.' }
    }
    finally {
      exports?.dispose()
      context.dispose()
    }
  }
}
