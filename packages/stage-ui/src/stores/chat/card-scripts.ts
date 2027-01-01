import type { RecipeLocalVersion } from '../../database/repos/recipe-locals.repo'
import type { CardFreshStep, CardPlace } from '../../libs/bubble-cards/card-ledger'
import type { CardRefusal, CardScriptHelp, CardScriptRun } from '../../libs/bubble-cards/part-runtime'
import type { ChatPartCall } from '../../types/chat'
import type { CardRunOutcome } from '../../workers/card-run/card-run-events'
import type { Recipe } from '../recipes'

import { errorMessageFrom } from '@moeru/std'
import { delay } from 'es-toolkit'
import { nanoid } from 'nanoid'

import { cardCallsRepo } from '../../database/repos/card-calls.repo'
import { recipeLocalsRepo, versionFor } from '../../database/repos/recipe-locals.repo'
import { CARD_STEP_TOOL_NAME } from '../../libs/bubble-cards/card-step'
import { waitWithSignal } from '../../utils/wait-with-signal'
import { runCardScript } from '../../workers/card-run/card-run'

/** The time between two looks at a file that a script follows. Each new text writes the state of the card. */
const FOLLOW_INTERVAL_MS = 1000

/**
 * Ends the script of the call that throws it, with the reason that the card gets. `owner`: the owner said no to the call.
 * `unknown`: nobody knows how the call ended, for example after a lost connection, and a second one can do its work twice.
 * Any other error of a call is thrown in the script.
 */
export class CardStop extends Error {
  constructor(readonly reason: Extract<CardRefusal, 'owner' | 'unknown'>, message: string) {
    super(message)
  }
}

/** A call of a card script to a tool of this computer. */
export interface CardToolCall {
  recipeId: string
  sessionId: string
  /** The name of the tool with its server, for example `airi-terminal::terminal_exec`. */
  tool: string
  args: Record<string, unknown>
}

/** What the scripts of the cards reach on this computer. Only the main window of the desktop app gives it. */
export interface CardDevice {
  /**
   * Calls a tool under the approval of the Host and gives its result. An error of the tool rejects, and a call that ends
   * the script rejects with {@link CardStop}. The call runs until it ends or `signal` stops it. `onWaiting` says when the
   * call waits for the owner, and when it starts to run.
   */
  callTool: (call: CardToolCall, signal: AbortSignal, onWaiting: (waits: boolean) => void) => Promise<unknown>
  /** Writes a file into the folder of the recipe and gives its full path. */
  writeFile: (recipeId: string, name: string, bytes: ArrayBuffer) => Promise<string>
  /** Reads a text file from the folder of the recipe. */
  readFile: (recipeId: string, name: string) => Promise<string | null>
  /** Moves the folder of the recipe to the trash. */
  removeFiles: (recipeId: string) => Promise<void>
  /** Moves the folders of all recipes of every profile to the trash. */
  removeAllFiles: () => Promise<void>
  /**
   * Waits for the results that a turn of the character still gets. A command that waits for the owner brings its result in
   * a new turn, so this also waits for the end of that turn and for its results.
   */
  resultsOf: (turnId: string) => Promise<void>
}

/** A call that the code of a step made, as the character reads it. */
export interface CardCodeCall {
  tool: string
  args: unknown
  result?: unknown
  error?: string
}

/** A step of this computer that went to the character, because its code is missing here or failed. */
export interface CardStepRequest {
  id: string
  sessionId: string
  recipeId: string
  recipe: string
  /** The name of the script that waits. */
  script: string
  /** The name of the step in `locals` of the module. */
  name: string
  /** What the step does, in the words of the module. */
  does: string
  /** The input of the call that came first. */
  input: unknown
  /** The code of the script that waits. It shows which fields of the result the recipe reads. */
  source: string
  /** The code of this computer that does not do the step, why, and the calls that it made. */
  failed?: { code: string, error: string, calls?: CardCodeCall[] }
}

/** The answer to a step: the code that does it on this computer, or why it cannot be done here. */
export type CardStepAnswer = { code: string } | { problem: string }

/**
 * How the code of an answer ran, for the character that wrote it.
 * - `done`: the code gave `value`, and the script went on with it.
 * - `failed`: the code threw `error`. The step waits for other code under the same id.
 * - `stopped`: the script ended first.
 * - `running`: the code still runs, and the character stopped waiting for it.
 */
export type CardCodeRun
  = | { state: 'done', value: unknown, calls: CardCodeCall[] }
    | { state: 'failed', error: string, calls: CardCodeCall[] }
    | { state: 'stopped', calls: CardCodeCall[] }
    | { state: 'running' }

/** A step that the character works on, for every script that waits for it. */
interface OpenStep {
  request: CardStepRequest
  /** How many scripts wait for the answer. */
  waiting: number
  answer: PromiseWithResolvers<CardStepAnswer>
  /** How the code of the answer ran in the first script that took it. */
  ran: PromiseWithResolvers<CardCodeRun>
  /** A script took the answer first, so its run is the one that the character reads. */
  taken?: true
  /** The character waits for the run, so code that fails goes back in the result of its call. */
  listens?: boolean
}

/** What the scripts need from the chat around them. */
export interface CardScriptsHost {
  /**
   * Gives a step to the character in the conversation of its card. Resolves at the end of the turn that reads it, to the id
   * of that turn, or to undefined when the chat did not take the message.
   */
  tell: (request: CardStepRequest, text: string) => Promise<string | undefined>
  /** Resolves when the chat stored the call. */
  storeCall: (place: CardPlace, call: ChatPartCall) => Promise<void>
  /** Other code took the place of the code of a step, so the questions about runs of the earlier code end. */
  codeChanged: (recipeId: string, name: string) => Promise<void>
  /** Stops the script on the work `work`. */
  stop: (place: CardPlace, work: string, reason: CardRefusal) => void
}

/** A script that runs, with what its helpers need. */
interface ScriptContext {
  recipe: Recipe
  place: CardPlace
  name: string
  /** The work of the script in the ledger. */
  work: string
  signal: AbortSignal
  startedAt: number
  /** What each step of this computer does, by name. */
  locals: Record<string, unknown>
  source: string
  /** The last call of the script failed, so the record already shows where the script stopped. */
  callFailed?: boolean
  /** The steps whose code ran here and has no yes of the owner yet, by name. */
  fresh: Map<string, CardFreshStep>
  /** Wakes the script when the code of a step starts, by the number of its `local` call. */
  starts: Map<number, () => void>
  /** The last thing that the character said about a step that it did not do. It knows that the script stops for it. */
  said?: string
  /** The writes of the record. The script ends after them, so the record never shows a call that ended as one that runs. */
  recorded: Promise<unknown>
}

/** The record under the card shows its own words for this error. */
export const NO_DEVICE = 'This device cannot do this. The desktop app of AIRI can.'

/** What the character reads for a step that waits. Its answer goes back with the tool of the steps. */
function stepText(request: CardStepRequest) {
  const { failed } = request
  return [
    `The card script "${request.script}" of the recipe "${request.recipe}" (id ${request.recipeId}) waits for the step "${request.name}" on this computer.`,
    `What the step does: ${request.does}`,
    `Its input now: ${JSON.stringify(request.input ?? null)}`,
    `The script that waits, which shows how it uses the result:\n${request.source}`,
    ...(failed
      ? [
          `This computer has code for the step that does not do it: ${failed.error}`,
          `The code:\n${failed.code}`,
          ...(failed.calls?.length ? [`The calls of that code and what they gave: ${JSON.stringify(failed.calls)}`] : []),
          `Repair this code. Answer with ${CARD_STEP_TOOL_NAME}, the step id "${request.id}", and \`edits\` that change only what the problem needs, so what works stays as it is. Give \`code\` only when the step needs another way.`,
        ]
      : [
          'This computer has no code for the step yet.',
          `Find out with your tools how this computer does it. Then answer with ${CARD_STEP_TOOL_NAME} and the step id "${request.id}".`,
        ]),
  ].join('\n')
}

function newStep(request: CardStepRequest): OpenStep {
  const open: OpenStep = { request, waiting: 0, answer: Promise.withResolvers(), ran: Promise.withResolvers() }
  // A script that stopped waits no more, and then nobody hears that the character gave no answer.
  open.answer.promise.catch(() => {})
  return open
}

/** One step of one recipe. Code for a step answers each script that waits for it. */
const keyOf = (recipeId: string, name: string) => JSON.stringify([recipeId, name])

/**
 * Runs the scripts of the recipe cards in the context that runs the cards. A script runs in a worker of its own, and its
 * steps of this computer run the code that this computer keeps for them.
 *
 * A step has one path for every case: the first use, another computer, and code that fails. The script waits, the
 * character answers the step in the conversation of the card, and the code runs at once. Code that throws goes back to the
 * character, which repairs it while the script waits. The open steps live in memory, because a script does not outlive
 * its context.
 *
 * New code stays without a yes of the owner until a run with it ended and the owner said that it works, because a program
 * can end without an error and still do nothing. The card asks for that once at the end of the run (see
 * `CardPartRuntime`).
 */
export class CardScripts {
  private device: CardDevice | undefined
  /** The steps that the character works on. */
  private readonly steps = new Map<string, OpenStep>()

  constructor(private readonly host: CardScriptsHost) {}

  /** Gives the scripts this computer. Returns the function that takes it back. */
  provideDevice(device: CardDevice) {
    this.device = device
    return () => {
      if (this.device === device)
        this.device = undefined
    }
  }

  /** Removes the folder of a recipe that is gone. */
  async removeFiles(recipeId: string) {
    await this.device?.removeFiles(recipeId)
  }

  /** Removes the folders of all recipes, when the owner deletes all data. */
  async removeAllFiles() {
    await this.device?.removeAllFiles()
  }

  /**
   * The steps that wait for an answer of the character in the conversation `sessionId`. Only the conversation that got the
   * message of a step answers it. A script of another conversation can wait for the same answer.
   */
  waitingSteps(sessionId: string): CardStepRequest[] {
    return [...this.steps.values()].filter(open => open.waiting > 0 && open.request.sessionId === sessionId).map(open => open.request)
  }

  /**
   * Answers the step `id`. The scripts that wait run the code at once, and this resolves when the first of them ended it.
   * `released` ends the wait of the character, and the code runs on. Undefined when no script waits for the step.
   */
  async answerStep(id: string, answer: CardStepAnswer, released: AbortSignal): Promise<CardCodeRun | undefined> {
    const found = [...this.steps].find(([, open]) => open.request.id === id && open.waiting > 0)
    if (!found)
      return undefined
    const [key, open] = found
    const { request } = open
    if ('code' in answer) {
      await recipeLocalsRepo.replace(request.recipeId, request.name, { code: answer.code, sentence: request.does, savedAt: Date.now(), unconfirmed: true })
      await this.host.codeChanged(request.recipeId, request.name)
    }
    this.steps.delete(key)
    open.listens = true
    open.answer.resolve(answer)
    if ('problem' in answer)
      return { state: 'stopped', calls: [] }
    return waitWithSignal(open.ran.promise, released).catch((): CardCodeRun => {
      open.listens = false
      return { state: 'running' }
    })
  }

  /** Ends the step `id` when the character gave no answer to it. The next press gives the step to the character again. */
  private leaveStep(key: string, id: string) {
    const open = this.steps.get(key)
    if (open?.request.id !== id)
      return
    this.steps.delete(key)
    open.answer.reject(new Error('The character gave no answer to this step.'))
  }

  /**
   * Runs a script of `recipe` until it ends or `signal` stops it. `help` answers the helpers that reach the part. `fresh`
   * holds the steps whose new code ran, and `known` says that the character knows why the script failed.
   */
  async run(place: CardPlace, recipe: Recipe, run: CardScriptRun, script: Pick<ScriptContext, 'locals' | 'source'>, help: CardScriptHelp, signal: AbortSignal): Promise<CardRunOutcome & { fresh: CardFreshStep[], known?: boolean }> {
    const context: ScriptContext = { recipe, place, name: run.name, work: run.work, signal, startedAt: Date.now(), ...script, fresh: new Map(), starts: new Map(), recorded: Promise.resolve() }
    const outcome = await runCardScript({
      module: recipe.module ?? '',
      name: `recipe-${recipe.id}.js`,
      path: ['runs', run.name],
      input: JSON.stringify({ value: run.value, data: run.part.data ?? null, state: run.part.state ?? null, stored: run.stored ?? null }),
      kind: 'card',
    }, (helper, args, bytes) => this.help(context, help, helper, args, bytes), signal)
      .catch((error: unknown) => ({ error: errorMessageFrom(error) ?? 'The script did not run.' }))
    // An error between two calls leaves no failed call, so the record names the script itself.
    if ('error' in outcome && !context.callFailed && !signal.aborted)
      await this.record(context, 'script', { name: run.name }, () => Promise.reject(new Error(outcome.error))).catch(() => {})
    await context.recorded
    return { ...outcome, fresh: await this.freshOf(context), known: 'error' in outcome && context.said !== undefined && outcome.error.includes(context.said) }
  }

  /** The steps whose new code ran and is still the code of this computer without a yes, so the card asks about no other. */
  private async freshOf({ recipe, fresh }: ScriptContext): Promise<CardFreshStep[]> {
    const steps = await Promise.all([...fresh.values()].map(async (step) => {
      const version = await this.codeOf(recipe.id, step.name, step.does)
      return version?.unconfirmed && version.savedAt === step.savedAt ? [step] : []
    }))
    return steps.flat()
  }

  /** The code that this computer runs for a step as `does` describes it. */
  private async codeOf(recipeId: string, name: string, does: string) {
    const kept = await recipeLocalsRepo.get(recipeId, name)
    return kept ? versionFor(kept, does) : undefined
  }

  /**
   * Runs a call and keeps its record: its state in the part of the card, and its arguments and its result on this device.
   * The script cannot write or skip the record, so the owner reads what really ran. A call that throws {@link CardStop}
   * ends the script here, so no other call of it starts.
   */
  private async record<T>(context: ScriptContext, tool: string, args: unknown, call: (onWaiting: (waits: boolean) => void) => Promise<T>): Promise<T> {
    const { place, signal, startedAt } = context
    const id = nanoid()
    const keep = (state: ChatPartCall['state'], details: { result?: unknown, error?: string } = {}) => {
      // A view reads the details when the state changes, so they are there before it.
      context.recorded = context.recorded
        .then(() => cardCallsRepo.set(place.sessionId, id, { args, ...details }))
        .catch(error => console.warn('[cards] The details of a call did not save:', errorMessageFrom(error)))
        .then(() => this.host.storeCall(place, { id, tool, state, run: startedAt }))
    }
    keep('running')
    try {
      const result = await call(waits => keep(waits ? 'waiting' : 'running'))
      context.callFailed = false
      keep('done', { result })
      return result
    }
    catch (error) {
      context.callFailed = true
      // A call that a stop of the script cut off also ends without a result.
      const stop = !signal.aborted && error instanceof CardStop ? error.reason : undefined
      keep(signal.aborted || stop === 'owner' ? 'stopped' : stop ?? 'error', { error: errorMessageFrom(error) })
      if (stop) {
        context.fresh.clear()
        this.host.stop(place, context.work, stop)
      }
      throw error
    }
  }

  private async help(context: ScriptContext, help: CardScriptHelp, helper: string, args: unknown[], bytes?: ArrayBuffer): Promise<unknown> {
    const { recipe } = context
    /** The folder of the recipe, after the same check as every other capability of the card. */
    const files = async () => {
      await help('useFiles', [])
      return this.ofDevice()
    }
    switch (helper) {
      case 'writeFile':
        return this.record(context, helper, { name: args[0] }, async () => (await files()).writeFile(recipe.id, String(args[0]), bytes ?? new TextEncoder().encode(String(args[1])).buffer))
      case 'readFile':
        return this.record(context, helper, { name: args[0] }, async () => (await files()).readFile(recipe.id, String(args[0])))
      // The record names a followed file when the script makes it, so the looks at it are no calls of their own.
      case 'textOf':
        return (await files()).readFile(recipe.id, String(args[0]))
      case 'nextText': {
        const device = await files()
        for (;;) {
          const text = await device.readFile(recipe.id, String(args[0]))
          if (text && text !== args[1])
            return text
          await delay(FOLLOW_INTERVAL_MS, { signal: context.signal })
        }
      }
      case 'ask':
        return this.record(context, helper, { prompt: args[0] }, () => help(helper, args))
      case 'fetch':
        return this.record(context, helper, args[0], () => help(helper, args))
      case 'local':
        // The character cannot give this device what it lacks, so the script ends here.
        this.ofDevice()
        await help('useTools', [])
        return this.runStep(context, String(args[0]), args[1], Number(args[2]))
      case 'stepStart':
        return new Promise<void>(resolve => context.starts.set(Number(args[0]), resolve))
      default:
        return help(helper, args)
    }
  }

  private ofDevice() {
    if (!this.device)
      throw new Error(NO_DEVICE)
    return this.device
  }

  /**
   * Runs a step with the code of this computer. Without code that works, the character answers it. `call` is the number of
   * the `local` call, which hears each start of the code.
   */
  private async runStep(context: ScriptContext, name: string, input: unknown, call: number): Promise<unknown> {
    const does = context.locals[name]
    if (typeof does !== 'string')
      throw new Error(`The module exports no \`locals.${name}\`, the sentence that says what the step does.`)
    const { recipe } = context
    const key = keyOf(recipe.id, name)
    /** The step whose answer runs here first, so the character hears how it went. */
    let answered: OpenStep | undefined
    try {
      for (;;) {
        const kept = await recipeLocalsRepo.get(recipe.id, name)
        const version = kept ? versionFor(kept, does) : undefined
        let failed: CardStepRequest['failed'] = kept ? { code: (version ?? kept).code, error: version?.problem ?? 'The recipe describes the step in another way now, so this code is out of date.' } : undefined
        if (version && !version.problem) {
          const ran = await this.runCode(context, { name, does, input, call, version })
          if (ran.state === 'done') {
            answered?.ran.resolve(ran)
            return ran.value
          }
          // Another script can have brought other code while this one ran, and then that code runs next.
          if ((await this.codeOf(recipe.id, name, does))?.savedAt !== version.savedAt)
            continue
          failed = { code: version.code, error: ran.error, calls: ran.calls }
          // The character that waits for this run repairs the code under the same id, and no message goes out. When another
          // conversation repairs it already, this script waits for that repair, and the character here is done.
          if (answered?.listens && !this.steps.has(key)) {
            this.steps.set(key, newStep({ ...answered.request, failed }))
            answered.ran.resolve(ran)
          }
          else {
            answered?.ran.resolve({ state: 'stopped', calls: [] })
          }
          answered = undefined
        }
        const open = this.openStep(context, { name, does, input, ...(failed ? { failed } : {}) })
        const answer = await this.record(context, 'step', { name, input }, (onWaiting) => {
          onWaiting(true)
          return this.answerOf(context, open)
        })
        answered = open.taken ? undefined : open
        open.taken = true
        if ('problem' in answer)
          throw new Error(context.said = answer.problem)
      }
    }
    finally {
      // A script that stopped ends the code without an outcome.
      answered?.ran.resolve({ state: 'stopped', calls: [] })
    }
  }

  private async answerOf(context: ScriptContext, open: OpenStep) {
    open.waiting++
    try {
      return await waitWithSignal(open.answer.promise, context.signal)
    }
    catch (error) {
      context.said = errorMessageFrom(error)
      throw error
    }
    finally {
      open.waiting--
    }
  }

  /** Runs the code of a step once. */
  private async runCode(context: ScriptContext, { name, does, input, call, version }: { name: string, does: string, input: unknown, call: number, version: RecipeLocalVersion }): Promise<Extract<CardCodeRun, { state: 'done' | 'failed' }>> {
    const { recipe, place, signal } = context
    const calls: CardCodeCall[] = []
    let started = false
    /** The code works on the computer now, so the step started, and the owner can judge the run after its end. */
    const begun = () => {
      if (started)
        return
      started = true
      context.starts.get(call)?.()
      if (version.unconfirmed)
        context.fresh.set(name, { name, does, savedAt: version.savedAt })
    }
    const outcome = await runCardScript({ module: version.code, name: `${name}.js`, path: ['default'], input: JSON.stringify({ input }), kind: 'local' }, async (_helper, [tool, args]) => {
      const made: CardCodeCall = { tool: String(tool), args }
      calls.push(made)
      try {
        return made.result = await this.record(context, made.tool, args, onWaiting => this.ofDevice().callTool({ recipeId: recipe.id, sessionId: place.sessionId, tool: made.tool, args: args as Record<string, unknown> }, signal, (waits) => {
          onWaiting(waits)
          if (!waits)
            begun()
        }))
      }
      catch (error) {
        made.error = errorMessageFrom(error)
        throw error
      }
    }, signal)
    if ('error' in outcome) {
      context.fresh.delete(name)
      return { state: 'failed', error: outcome.error, calls }
    }
    begun()
    return { state: 'done', value: outcome.value, calls }
  }

  /** The step that the character works on, or a new one, which goes to the character. */
  private openStep({ recipe, place, name: script, source }: ScriptContext, step: Pick<CardStepRequest, 'name' | 'does' | 'input' | 'failed'>): OpenStep {
    const key = keyOf(recipe.id, step.name)
    const known = this.steps.get(key)
    if (known?.request.does === step.does)
      return known
    const open = newStep({ id: nanoid(), sessionId: place.sessionId, recipeId: recipe.id, recipe: recipe.name, script, source, ...step })
    this.steps.set(key, open)
    // The turn that reads the step is the work on it. A chat without a model takes no message and has no such turn.
    void this.host.tell(open.request, stepText(open.request)).then(async (turnId) => {
      if (turnId !== undefined)
        await this.device?.resultsOf(turnId)
      this.leaveStep(key, open.request.id)
    })
    return open
  }
}
