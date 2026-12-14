import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from 'quickjs-emscripten'

import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten'

/** An event that a part of a card sends to its script, for example a press on a cell of a Board. */
export interface CardEvent {
  name: string
  value?: unknown
}

/** What a card script asks the chat to do after an event. */
export type CardEffect
  = | { send: string }
    | { update: { state: unknown, text: string } }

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
 * A card script that runs in its own QuickJS runtime. A card exports `view(data, state)`, which returns the program of
 * the card, and can export `on(event, data, state)`, which returns an effect. A module exports one card at its top, or
 * several cards by name in `cards`, as the module of a recipe does. The script keeps nothing between calls: the
 * producer made `data`, and the card writes `state` back to its part.
 *
 * The runtime has no host functions. Each function that a host injects is a permission that the owner grants.
 *
 * The runtime lives until `dispose`. The table withdraws the card first, so no part draws with a disposed script.
 */
export class CardScript {
  private constructor(
    private readonly runtime: QuickJSRuntime,
    private readonly context: QuickJSContext,
    private readonly exports: QuickJSHandle,
  ) {}

  /**
   * Evaluates the module source of a card script.
   *
   * @throws {Error} When the module does not evaluate, or exports neither `view` nor `cards`.
   */
  static async load(source: string, name: string): Promise<CardScript> {
    const quickjs = await getQuickJS()
    const runtime = quickjs.newRuntime()
    runtime.setMemoryLimit(MEMORY_LIMIT_BYTES)
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + CALL_BUDGET_MS))
    const context = runtime.newContext()
    try {
      const evaluated = context.unwrapResult(context.evalCode(source, name, { type: 'module' }))
      // A module without top-level await settles at once. Its jobs run here, so its exports are ready.
      runtime.executePendingJobs()
      const state = context.getPromiseState(evaluated)
      if (state.type === 'rejected') {
        // The runtime refuses to dispose while a handle lives, so the error goes before the throw.
        const reason = state.error.consume(error => context.dump(error))
        evaluated.dispose()
        throw new Error(`The card script ${name} failed to load: ${reason?.message ?? String(reason)}`)
      }
      if (state.type === 'pending') {
        evaluated.dispose()
        throw new Error(`The card script ${name} did not finish loading.`)
      }
      // A settled promise gives its value as a new handle, so the promise itself goes. A module that is no promise is
      // its own exports.
      if (!state.notAPromise)
        evaluated.dispose()
      const exports = state.value
      const hasView = context.getProp(exports, 'view').consume(view => context.typeof(view)) === 'function'
      const hasCards = context.getProp(exports, 'cards').consume(cards => context.typeof(cards)) === 'object'
      if (!hasView && !hasCards) {
        exports.dispose()
        throw new Error(`The card script ${name} exports neither a view function nor cards.`)
      }
      return new CardScript(runtime, context, exports)
    }
    catch (error) {
      context.dispose()
      runtime.dispose()
      throw error
    }
  }

  /**
   * The program of the card for this part, or `undefined` when the script returns none or fails.
   *
   * @param data What the producer of the part made.
   * @param state What the card wrote back, or `undefined`.
   * @param card The name of the card in `cards`.
   * @default card the card at the top of the module
   */
  view(data: unknown, state: unknown, card?: string): string | undefined {
    const value = this.call(card ? ['cards', card, 'view'] : ['view'], [data, state])
    return typeof value === 'string' && value.trim() ? value : undefined
  }

  /** The effect of an event, or `undefined` when the script has no `on`, returns nothing, or fails. */
  on(event: CardEvent, data: unknown, state: unknown, card?: string): CardEffect | undefined {
    const value = this.call(card ? ['cards', card, 'on'] : ['on'], [event, data, state])
    if (typeof value !== 'object' || value === null)
      return undefined
    if ('send' in value && typeof value.send === 'string')
      return { send: value.send }
    if ('update' in value && typeof value.update === 'object' && value.update !== null && 'text' in value.update && typeof value.update.text === 'string')
      return { update: { state: 'state' in value.update ? value.update.state : undefined, text: value.update.text } }
    return undefined
  }

  /**
   * Explains what `view` makes for this part: the program, or the problem that keeps it from one. The check of a
   * recipe reads it, so the model learns why a card does not draw.
   *
   * @param data What the producer of the part made.
   * @param state What the card wrote back, or `undefined`.
   * @param card The name of the card in `cards`.
   * @default card the card at the top of the module
   */
  explainView(data: unknown, state: unknown, card?: string): { program: string } | { problem: string } {
    const path = card ? ['cards', card, 'view'] : ['view']
    const outcome = this.invoke(path, [data, state])
    if ('missing' in outcome) {
      if (!card)
        return { problem: 'The module exports no `view` function.' }
      const names = this.cardNames()
      return { problem: names.length ? `The module has no \`cards["${card}"].view\`. Its cards are: ${names.join(', ')}. Name the card in \`cards\` as in the recipe.` : 'The module exports no `cards` object.' }
    }
    if ('error' in outcome)
      return { problem: `\`view\` threw: ${outcome.error}` }
    if (typeof outcome.value !== 'string')
      return { problem: `\`view\` returned ${outcome.value === null ? 'null' : typeof outcome.value}. It must return the card program as a string.` }
    if (!outcome.value.trim())
      return { problem: '`view` returned an empty string. It must return the card program.' }
    return { program: outcome.value }
  }

  dispose() {
    this.exports.dispose()
    this.context.dispose()
    this.runtime.dispose()
  }

  /** The names in `cards` of the module. */
  private cardNames(): string[] {
    const context = this.context
    const cards = context.getProp(this.exports, 'cards')
    try {
      if (context.typeof(cards) !== 'object')
        return []
      const keys = context.getProp(context.global, 'Object').consume(object => context.getProp(object, 'keys'))
      const result = context.callFunction(keys, context.undefined, cards)
      keys.dispose()
      if (result.error) {
        result.error.dispose()
        return []
      }
      const names = result.value.consume(value => context.dump(value))
      return Array.isArray(names) ? names.map(String) : []
    }
    finally {
      cards.dispose()
    }
  }

  /** Calls an export with JSON arguments, and returns its result as JSON, or `undefined` when the call fails. */
  private call(path: readonly string[], args: unknown[]): unknown {
    const outcome = this.invoke(path, args)
    return 'value' in outcome ? outcome.value : undefined
  }

  /**
   * Calls an export with JSON arguments. The outcome says whether the export is missing, threw, or returned a value as
   * JSON.
   */
  private invoke(path: readonly string[], args: unknown[]): { value: unknown } | { error: string } | { missing: true } {
    const context = this.context
    this.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + CALL_BUDGET_MS))
    // Each step of the path reads one property. A step on a value that is no object reads undefined.
    // `context.undefined` is static, so disposing it does nothing.
    let fn = this.exports.dup()
    for (const key of path) {
      const next = context.typeof(fn) === 'object' ? context.getProp(fn, key) : context.undefined
      fn.dispose()
      fn = next
    }
    const parse = context.getProp(context.global, 'JSON').consume(json => context.getProp(json, 'parse'))
    const handles: QuickJSHandle[] = []
    try {
      if (context.typeof(fn) !== 'function')
        return { missing: true }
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
      fn.dispose()
      parse.dispose()
    }
  }
}
