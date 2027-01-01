import type { CardPlace } from '../../libs/bubble-cards/card-ledger'
import type { CardScriptHelp, CardScriptRun } from '../../libs/bubble-cards/part-runtime'
import type { ChatPartCall } from '../../types/chat'
import type { CardRunOutcome } from '../../workers/card-run/card-run-events'
import type { Recipe } from '../recipes'

import { errorMessageFrom } from '@moeru/std'
import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'

import { cardCallsRepo } from '../../database/repos/card-calls.repo'
import { fitsStep, recipeLocalsRepo } from '../../database/repos/recipe-locals.repo'
import { CARD_STEP_TOOL_NAME } from '../../libs/bubble-cards/card-step'
import { runCardScript } from '../../workers/card-run/card-run'

/**
 * The owner said no to a call. The script stops there. An ordinary error goes to the character as code that failed, and the
 * character then asks for the same action in another way.
 */
export class CardCallDeclined extends Error {
  constructor() {
    super('The owner declined this call.')
  }
}

/**
 * A call reached its tool, and nobody knows how it ended, for example after a lost connection. The script stops there.
 * Code that failed goes to the character, and its next version runs the same action once more.
 */
export class CardCallUnknown extends Error {}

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
   * Calls a tool under the approval of the Host and gives its result. An error of the tool rejects. A no of the owner
   * rejects with {@link CardCallDeclined}, and a lost result with {@link CardCallUnknown}. The call runs until it ends or
   * `signal` stops it. `onWaiting` says when the call waits for the owner, and when the owner allowed it.
   */
  callTool: (call: CardToolCall, signal: AbortSignal, onWaiting: (waits: boolean) => void) => Promise<unknown>
  /** Writes a file into the folder of the recipe and gives its full path. */
  writeFile: (recipeId: string, name: string, bytes: ArrayBuffer) => Promise<string>
  /** Reads a text file from the folder of the recipe. */
  readFile: (recipeId: string, name: string) => Promise<string>
  /** Whether a command of a chat waits for the approval of the owner. Its result starts the next turn of the chat. */
  waitsForApproval: (sessionId: string) => boolean
}

/** A step of this computer that went to the character, because its code is missing here or failed. */
export interface CardStepRequest {
  /** It names one `local` call. A script that starts again with the same input takes the id of its stopped call. */
  id: string
  sessionId: string
  recipeId: string
  /** The name of the recipe. */
  recipe: string
  /** The name of the script that waits. */
  script: string
  /** The name of the step in `locals` of the module. */
  name: string
  /** What the step does, in the words of the module. */
  does: string
  input: unknown
  /** The code of the script that waits. It shows which fields of the result the recipe reads. */
  source: string
  /** The code of this computer that does not do the step, and why. */
  failed?: { code: string, error: string }
}

/**
 * The answer to a step. `code` does the step here from now on, and the owner approved it with the words in `does`.
 * `result` is the result of this one time, which the character made with its own tools. `problem` fails the step in the
 * script. `declined` says that the owner wants no code for the step, so the script stops.
 */
export type CardStepAnswer = { code: string, does?: string } | { result: unknown } | { problem: string } | { declined: true }

/** How the first run of code on trial ended. The tool that gave the code reads it. */
export interface CardTrialRun {
  /**
   * - `done`: the code gave `value`.
   * - `failed`: the code threw `error`.
   * - `declined`: the owner said no to a call of the code.
   * - `stopped`: the script ended before the code, or the result of a call got lost.
   */
  state: 'done' | 'failed' | 'declined' | 'stopped'
  value?: unknown
  error?: string
  /** The calls of the code, with what each one gave. */
  calls: Array<{ tool: string, args: unknown, result?: unknown, error?: string }>
}

/**
 * What becomes of code on trial. `kept`: this computer keeps it. `changed`: the character writes other code, and the
 * script waits for it. `declined`: the script stops.
 */
export type CardTrialVerdict = 'kept' | 'changed' | 'declined'

/** Code that the owner allowed to run, and that this computer does not keep yet. */
interface CodeTrial {
  request: CardStepRequest
  code: string
  does?: string
  verdict: PromiseWithResolvers<CardTrialVerdict>
  /** Stops the code when the verdict is no. */
  controller: AbortController
}

/** A `local` call without an answer. It stays after its script stopped, so code for the step still lands. */
interface OpenStep {
  request: CardStepRequest
  /** The character got the step. A call that waits for the code of an earlier call of the step did not go out yet. */
  told: boolean
  /** Gives the answer to the script. Absent after the script stopped. */
  answer?: (answer: CardStepAnswer) => void
}

/** What the scripts need from the chat around them. */
export interface CardScriptsHost {
  /** Gives a step to the character in the conversation of its card. */
  tell: (request: CardStepRequest, text: string) => void
  /** Stores the state of a call in the part of its card. */
  storeCall: (place: CardPlace, call: ChatPartCall) => void
  /** Whether a turn of a chat runs or waits in line. */
  hasTurn: (sessionId: string) => boolean
  /** The owner declined a call of a script, so the script stops. */
  declined: (place: CardPlace, script: string) => void
  /** The code on trial for the step `id` ended a run. */
  tried: (id: string, run: CardTrialRun) => void
  /** A step of a script starts or stops to wait for the character or the owner. */
  waitingChanged: (place: CardPlace, script: string, waits: boolean) => void
}

/** A script that runs, with what its helpers need. */
interface ScriptContext {
  recipe: Recipe
  place: CardPlace
  name: string
  signal: AbortSignal
  /** What each step of this computer does, by name. */
  locals: Record<string, unknown>
  /** The code of the script. */
  source: string
  /** The last call of the script failed, so the record already shows where the script stopped. */
  callFailed?: boolean
  /** Wakes the script when the code of a step starts, by the number of its `local` call. */
  starts: Map<number, () => void>
}

/** Resolves with `promise`, or rejects with the reason of `signal` once it aborts. */
async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const stop = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([promise, aborted.promise])
  }
  finally {
    signal.removeEventListener('abort', stop)
  }
}

const NO_DEVICE = 'This device cannot do this. The desktop app of AIRI can.'

/** What the character reads for a step that waits. Its answer goes back with the tool of the steps. */
function stepText(request: CardStepRequest) {
  return [
    `The card script "${request.script}" of the recipe "${request.recipe}" waits for the step "${request.name}" on this computer.`,
    `What the step does: ${request.does}`,
    `Its input now: ${JSON.stringify(request.input ?? null)}`,
    `The script that waits, which shows how it uses the result:\n${request.source}`,
    ...(request.failed
      ? [`The code that this computer has for the step does not do it: ${request.failed.error}`, `The code:\n${request.failed.code}`]
      : ['This computer has no code for the step yet.']),
    `Find out with your tools how this computer does it. Then answer with ${CARD_STEP_TOOL_NAME} and the step "${request.id}".`,
  ].join('\n')
}

/**
 * Runs the scripts of the recipe cards in the context that runs the cards. A script runs in a worker of its own, and its
 * steps of this computer run the code that this computer keeps for them.
 *
 * A step has one path for every case: the first use, another computer, and code that fails. The script waits, the
 * character answers the step in the conversation of the card, and the script goes on. Code belongs to the step of the
 * recipe, so it answers every call of the step, and it still lands after the owner pressed on the card meanwhile. A result
 * belongs to the input of one call. The open steps live in memory, because a script does not outlive its context.
 *
 * New code runs on trial. A program can end without an error and still do nothing, for example a player that cannot read
 * the format, and only the owner hears that. So the script holds the result of the code until the verdict.
 */
export class CardScripts {
  private device: CardDevice | undefined
  /** The `local` calls without an answer, by their id. */
  private readonly steps = new Map<string, OpenStep>()
  /** The code on trial, by the id of its step. */
  private readonly trials = new Map<string, CodeTrial>()

  constructor(private readonly host: CardScriptsHost) {}

  /** Gives the scripts this computer. Returns the function that takes it back. */
  provideDevice(device: CardDevice) {
    this.device = device
    return () => {
      if (this.device === device)
        this.device = undefined
    }
  }

  /** The step that waits for an answer under `id`. Undefined for a step that has one, and from before the start of AIRI. */
  stepOf(id: string) {
    return this.steps.get(id)?.request
  }

  /** The open calls of the step that `request` describes, without the call of `request`. */
  private otherCallsOf({ id, recipeId, name, does }: Pick<CardStepRequest, 'id' | 'recipeId' | 'name' | 'does'>) {
    return [...this.steps.values()].filter(({ request }) => request.id !== id && request.recipeId === recipeId && request.name === name && request.does === does)
  }

  private tell(open: OpenStep) {
    open.told = true
    this.host.tell(open.request, stepText(open.request))
  }

  /**
   * Answers a step. `taken`: a script goes on with the answer, and code is on trial until {@link settleTrial}. `untried`:
   * no script waits for the step now, so nothing can try the code, and the character gets it back at the next run. `gone`:
   * no script waits for the result, because it belongs to one input.
   */
  async answerStep(id: string, answer: CardStepAnswer): Promise<'taken' | 'untried' | 'gone'> {
    const step = this.steps.get(id)
    if (!step)
      return 'gone'
    const others = this.otherCallsOf(step.request)
    // A call that waits for the code of this one shares a no of the owner too. Another call got a message of its own.
    const shared = 'code' in answer ? others : 'declined' in answer ? others.filter(open => !open.told) : []
    const answered = [step, ...shared]
    const taken = answered.some(open => open.answer)
    if ('code' in answer) {
      if (taken)
        this.trials.set(id, { request: step.request, ...answer, verdict: Promise.withResolvers(), controller: new AbortController() })
      else
        await this.keepCode(step.request, answer, 'The script stopped before this code ran, so nobody knows whether it works.')
    }
    for (const open of answered) {
      this.steps.delete(open.request.id)
      open.answer?.(answer)
    }
    // This answer brought no code, so the next call that waited for it goes to the character with its own input.
    const next = others.find(open => !open.told && open.answer && !shared.includes(open))
    if (next)
      this.tell(next)
    if (taken)
      return 'taken'
    return 'code' in answer ? 'untried' : 'gone'
  }

  private async keepCode({ recipeId, name, does: sentence }: CardStepRequest, { code, does }: Pick<CodeTrial, 'code' | 'does'>, problem?: string) {
    await recipeLocalsRepo.set({ recipeId, name, code, does, sentence, ...(problem ? { problem } : {}), savedAt: Date.now() })
  }

  /** Ends the trial of the code for the step `id`. The scripts that ran the code go on, wait for other code, or stop. */
  async settleTrial(id: string, verdict: CardTrialVerdict) {
    const trial = this.trials.get(id)
    if (!trial)
      return
    if (verdict === 'kept')
      await this.keepCode(trial.request, trial)
    this.trials.delete(id)
    // The character answers the same step with its next code, also when the script stopped meanwhile.
    if (verdict === 'changed')
      this.steps.set(id, { request: trial.request, told: true })
    trial.verdict.resolve(verdict)
    if (verdict !== 'kept')
      trial.controller.abort(new Error('The owner did not keep the code.'))
  }

  /** Runs a script of `recipe` until it ends or `signal` stops it. `help` answers the helpers that reach the part. */
  async run(place: CardPlace, recipe: Recipe, run: CardScriptRun, script: Pick<ScriptContext, 'locals' | 'source'>, help: CardScriptHelp, signal: AbortSignal): Promise<CardRunOutcome> {
    const context: ScriptContext = { recipe, place, name: run.name, signal, ...script, starts: new Map() }
    const outcome = await runCardScript({
      module: recipe.module ?? '',
      name: `recipe-${recipe.id}.js`,
      path: ['runs', run.name],
      input: JSON.stringify({ value: run.value, data: run.part.data ?? null, state: run.part.state ?? null, stored: run.stored ?? null }),
      kind: 'card',
    }, (helper, args, bytes) => this.help(context, help, helper, args, bytes), signal)
    // An error between two calls leaves no failed call, so the record names the script itself.
    if ('error' in outcome && !context.callFailed)
      await this.recorded(context, 'script', { name: run.name }, () => Promise.reject(new Error(outcome.error))).catch(() => {})
    return outcome
  }

  /**
   * Runs a call and keeps its record: its state in the part of the card, and its arguments and its result on this device.
   * The script cannot write or skip the record, so the owner reads what really ran.
   */
  private async recorded<T>(context: ScriptContext, tool: string, args: unknown, call: (onWaiting: (waits: boolean) => void) => Promise<T>): Promise<T> {
    const { place, signal } = context
    const id = nanoid()
    // A view reads the details when the state changes, so they are there before it.
    let kept = Promise.resolve()
    const keep = (state: ChatPartCall['state'], details: { result?: unknown, error?: string } = {}) => {
      kept = kept
        .then(() => cardCallsRepo.set(place.sessionId, id, { args, ...details }))
        .catch(error => console.warn('[cards] The details of a call did not save:', errorMessageFrom(error)))
        .then(() => this.host.storeCall(place, { id, tool, state }))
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
      const state = signal.aborted ? 'stopped' : error instanceof CardCallUnknown ? 'unknown' : 'error'
      keep(state, { error: errorMessageFrom(error) })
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
        return this.recorded(context, helper, { name: args[0] }, async () => (await files()).writeFile(recipe.id, String(args[0]), bytes ?? new TextEncoder().encode(String(args[1])).buffer))
      case 'readFile':
        return this.recorded(context, helper, { name: args[0] }, async () => (await files()).readFile(recipe.id, String(args[0])))
      case 'ask':
        return this.recorded(context, helper, { prompt: args[0] }, () => help(helper, args))
      case 'fetch':
        return this.recorded(context, helper, args[0], () => help(helper, args))
      case 'local':
        await help('useTools', [])
        return this.runStep(context, String(args[0]), args[1], Number(args[2]))
      case 'stepStart':
        return new Promise<void>(resolve => context.starts.set(Number(args[0]), resolve))
      default:
        return help(helper, args)
    }
  }

  /** An async function, so a device that is missing fails inside the record of its call. */
  private async callTool({ recipe, place, name, signal }: ScriptContext, tool: string, args: Record<string, unknown>, onWaiting: (waits: boolean) => void) {
    let waited = false
    try {
      return await this.ofDevice().callTool({ recipeId: recipe.id, sessionId: place.sessionId, tool, args }, signal, (waits) => {
        waited = waits
        this.host.waitingChanged(place, name, waits)
        onWaiting(waits)
      })
    }
    catch (error) {
      if (error instanceof CardCallDeclined)
        this.host.declined(place, name)
      throw error
    }
    finally {
      // A question that closed without a yes ends the call, and the script can go on.
      if (waited)
        this.host.waitingChanged(place, name, false)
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
    let failed: CardStepRequest['failed']
    for (;;) {
      // Another press can come during a trial. It runs the same code, and the same verdict holds for it.
      const trial = [...this.trials.values()].find(({ request }) => request.recipeId === recipe.id && request.name === name && request.does === does)
      const kept = trial ? undefined : await recipeLocalsRepo.get(recipe.id, name)
      const code = trial?.code ?? (kept && fitsStep(kept, does) ? kept.code : undefined)
      if (code !== undefined && code !== failed?.code) {
        const ran = await this.runCode(context, { name, input, call, code }, trial)
        const verdict = trial ? await this.verdictOf(context, trial) : 'kept'
        if (verdict === 'declined')
          this.decline(context)
        if (verdict === 'kept') {
          if ('value' in ran)
            return ran.value
          failed = { code, error: ran.error }
        }
      }
      if (kept && code === undefined)
        failed ??= { code: kept.code, error: kept.problem ?? 'The recipe describes the step in another way now, so this code is out of date.' }
      const problem = failed
      const answer = await this.recorded(context, 'step', { name, input }, (onWaiting) => {
        onWaiting(true)
        return this.askCharacter(context, { name, does, input, ...(problem ? { failed: problem } : {}) })
      })
      if ('result' in answer)
        return answer.result
      if ('problem' in answer)
        throw new Error(answer.problem)
      if ('declined' in answer)
        this.decline(context)
      failed = undefined
    }
  }

  /** Stops the script for the owner, who said no. */
  private decline({ place, name }: ScriptContext): never {
    this.host.declined(place, name)
    throw new CardCallDeclined()
  }

  /** Waits for the verdict on the code. The card shows the script as waiting meanwhile. */
  private async verdictOf({ place, name, signal }: ScriptContext, trial: CodeTrial) {
    this.host.waitingChanged(place, name, true)
    try {
      return await untilAborted(trial.verdict.promise, signal)
    }
    finally {
      this.host.waitingChanged(place, name, false)
    }
  }

  /** Runs the code of a step once. A trial gets the calls of the code and how it ended. */
  private async runCode(context: ScriptContext, { name, input, call, code }: { name: string, input: unknown, call: number, code: string }, trial: CodeTrial | undefined): Promise<{ value: unknown } | { error: string }> {
    const signal = trial ? AbortSignal.any([context.signal, trial.controller.signal]) : context.signal
    const run: ScriptContext = { ...context, signal }
    const calls: CardTrialRun['calls'] = []
    const ended = (how: Omit<CardTrialRun, 'calls'>) => {
      // The owner can answer while the code still runs, and nobody reads its end then.
      if (trial && this.trials.get(trial.request.id) === trial)
        this.host.tried(trial.request.id, { ...how, calls })
    }
    const started = () => context.starts.get(call)?.()
    let stopped: CardCallDeclined | CardCallUnknown | undefined
    started()
    try {
      const outcome = await runCardScript({ module: code, name: `${name}.js`, path: ['default'], input: JSON.stringify({ input }), kind: 'local' }, async (_helper, [tool, args]) => {
        const made: CardTrialRun['calls'][number] = { tool: String(tool), args }
        const first = calls.push(made) === 1
        try {
          const result = await this.recorded(run, made.tool, args, onWaiting => this.callTool(run, made.tool, args as Record<string, unknown>, (waits) => {
            onWaiting(waits)
            // Nothing ran before the owner allowed the first call, so the step starts now.
            if (first && !waits)
              started()
          }))
          made.result = result
          return result
        }
        catch (error) {
          made.error = errorMessageFrom(error)
          if (error instanceof CardCallDeclined || error instanceof CardCallUnknown)
            stopped = error
          throw error
        }
      }, signal)
      if ('error' in outcome) {
        if (stopped instanceof CardCallUnknown)
          throw stopped
        ended({ state: 'failed', error: outcome.error })
        return { error: outcome.error }
      }
      ended({ state: 'done', value: outcome.value })
      return { value: outcome.value }
    }
    catch (error) {
      ended({ state: stopped instanceof CardCallDeclined ? 'declined' : 'stopped' })
      // The verdict stopped the code, and the script itself goes on with it.
      if (trial?.controller.signal.aborted && !context.signal.aborted)
        return { error: errorMessageFrom(error) ?? 'The code stopped.' }
      throw error
    }
    finally {
      context.callFailed = run.callFailed
    }
  }

  /**
   * Gives a step to the character and waits for the answer. While the character works on a call of the step, another call
   * waits for that answer first, because code answers both.
   */
  private async askCharacter({ recipe, place, name: script, source, signal }: ScriptContext, step: Pick<CardStepRequest, 'name' | 'does' | 'input' | 'failed'>): Promise<CardStepAnswer> {
    signal.throwIfAborted()
    const { sessionId } = place
    const id = nanoid()
    const calls = this.otherCallsOf({ id, recipeId: recipe.id, name: step.name, does: step.does }).filter(open => open.request.sessionId === sessionId)
    // The script stopped and started again with the same input, so the answer to the stopped call fits this one.
    const stopped = calls.find(open => !open.answer && isEqual(open.request.input, step.input))
    const { promise, resolve } = Promise.withResolvers<CardStepAnswer>()
    const open: OpenStep = {
      request: { id: stopped?.request.id ?? id, sessionId, recipeId: recipe.id, recipe: recipe.name, script, source, ...step },
      told: stopped?.told ?? false,
      answer: resolve,
    }
    this.steps.set(open.request.id, open)
    this.host.waitingChanged(place, script, true)
    // A command that waits for the owner, and the turn after it, belong to the same work on the step.
    const working = calls.some(open => open.told) && (this.host.hasTurn(sessionId) || this.device?.waitsForApproval(sessionId))
    if (!working)
      this.tell(open)
    try {
      return await untilAborted(promise, signal)
    }
    finally {
      open.answer = undefined
      this.host.waitingChanged(place, script, false)
    }
  }
}
