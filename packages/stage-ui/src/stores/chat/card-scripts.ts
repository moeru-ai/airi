import type { CardPlace } from '../../libs/bubble-cards/card-ledger'
import type { CardScriptHelp, CardScriptRun } from '../../libs/bubble-cards/part-runtime'
import type { ChatPartCall } from '../../types/chat'
import type { CardRunOutcome } from '../../workers/card-run/card-run-events'
import type { Recipe } from '../recipes'

import { errorMessageFrom } from '@moeru/std'
import { nanoid } from 'nanoid'

import { cardCallsRepo } from '../../database/repos/card-calls.repo'
import { recipeLocalsRepo } from '../../database/repos/recipe-locals.repo'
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
   * Calls a tool under the approval of the Host and gives its result. An error of the tool rejects, and a no of the owner
   * rejects with {@link CardCallDeclined}. The call runs until it ends or `signal` stops it. `onWaiting` says when the call starts and stops to wait for the owner.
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
  /** It stays for the step of the recipe, also when the script starts again while the character works. */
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
  /** The code of this computer that failed, and its error. */
  failed?: { code: string, error: string }
}

/**
 * The answer of the character to a step. `code` does the step here from now on, and the owner approved it with the words
 * in `does`. `result` is
 * the result of this one time, which the character made with its own tools. `problem` fails the step in the script.
 */
export type CardStepAnswer = { code: string, does?: string } | { result: unknown } | { problem: string }

/** A step that went to the character, with the scripts that wait for it now. */
interface OpenStep {
  request: CardStepRequest
  waiting: Set<(answer: CardStepAnswer) => void>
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

const NO_DEVICE = 'This device cannot do this. The desktop app of AIRI can.'

/** What the character reads for a step that waits. Its answer goes back with the tool of the steps. */
function stepText(request: CardStepRequest) {
  return [
    `The card script "${request.script}" of the recipe "${request.recipe}" waits for the step "${request.name}" on this computer.`,
    `What the step does: ${request.does}`,
    `Its input now: ${JSON.stringify(request.input ?? null)}`,
    `The script that waits, which shows how it uses the result:\n${request.source}`,
    ...(request.failed
      ? [`The code of the step on this computer failed: ${request.failed.error}`, `The code:\n${request.failed.code}`]
      : ['This computer has no code for the step yet.']),
    `Find out with your tools how this computer does it. Then answer with ${CARD_STEP_TOOL_NAME} and the step "${request.id}".`,
  ].join('\n')
}

/**
 * Runs the scripts of the recipe cards in the context that runs the cards. A script runs in a worker of its own, and its
 * steps of this computer run the code that this computer keeps for them.
 *
 * A step has one path for every case: the first use, another computer, and code that fails. The script waits, the
 * character answers the step in the conversation of the card, and the script goes on. An answer with code belongs to the
 * step of the recipe and not to one run of it. So the owner can press and drag on the card meanwhile, and the code still
 * lands. The open steps live in memory, because a script does not outlive its context.
 */
export class CardScripts {
  private device: CardDevice | undefined
  /** The steps that went to the character since the start, by recipe and name. */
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

  /** The step that went to the character under `id`. Undefined for a step from before the start of AIRI. */
  stepOf(id: string) {
    return [...this.steps.values()].find(step => step.request.id === id)?.request
  }

  /**
   * Answers a step. `kept`: this computer keeps the code, and no script waits for the step now, so the next run uses it.
   * `gone`: no script waits for the result, because it belongs to one input.
   */
  async answerStep(id: string, answer: CardStepAnswer): Promise<'taken' | 'kept' | 'gone'> {
    const step = [...this.steps.values()].find(step => step.request.id === id)
    if (!step)
      return 'gone'
    const { recipeId, name } = step.request
    if ('code' in answer)
      await recipeLocalsRepo.set({ recipeId, name, code: answer.code, does: answer.does, savedAt: Date.now() })
    const waited = step.waiting.size > 0
    step.waiting.forEach(resolve => resolve(answer))
    step.waiting.clear()
    if (waited)
      return 'taken'
    return 'code' in answer ? 'kept' : 'gone'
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
      keep(signal.aborted ? 'stopped' : 'error', { error: errorMessageFrom(error) })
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
  private async callTool(context: ScriptContext, tool: string, args: Record<string, unknown>, onWaiting: (waits: boolean) => void) {
    try {
      return await this.ofDevice().callTool({ recipeId: context.recipe.id, sessionId: context.place.sessionId, tool, args }, context.signal, onWaiting)
    }
    catch (error) {
      if (error instanceof CardCallDeclined)
        this.host.declined(context.place, context.name)
      throw error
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
    const { recipe, signal } = context
    let code = (await recipeLocalsRepo.get(recipe.id, name))?.code
    let failed: CardStepRequest['failed']
    for (;;) {
      if (code !== undefined) {
        context.starts.get(call)?.()
        const outcome = await runCardScript({ module: code, name: `${name}.js`, path: ['default'], input: JSON.stringify({ input }), kind: 'local' }, (_helper, [tool, args]) => this.recorded(context, String(tool), args, onWaiting => this.callTool(context, String(tool), args as Record<string, unknown>, onWaiting)), signal)
        if (!('error' in outcome))
          return outcome.value
        failed = { code, error: outcome.error }
      }
      const problem = failed
      const answer = await this.recorded(context, 'step', { name, input }, (onWaiting) => {
        onWaiting(true)
        return this.askCharacter(context, { name, does, input, ...(problem ? { failed: problem } : {}) })
      })
      if ('result' in answer)
        return answer.result
      if ('problem' in answer)
        throw new Error(answer.problem)
      code = answer.code
    }
  }

  /** Gives a step to the character and waits for the answer. A step that the character works on gets no second message. */
  private async askCharacter({ recipe, place, name: script, source, signal }: ScriptContext, step: Pick<CardStepRequest, 'name' | 'does' | 'input' | 'failed'>): Promise<CardStepAnswer> {
    signal.throwIfAborted()
    const { sessionId } = place
    const key = JSON.stringify([recipe.id, step.name])
    const before = this.steps.get(key)
    const request: CardStepRequest = { id: before?.request.id ?? nanoid(), sessionId, recipeId: recipe.id, recipe: recipe.name, script, source, ...step }
    const open: OpenStep = { request, waiting: before?.waiting ?? new Set() }
    this.steps.set(key, open)
    const { promise, resolve, reject } = Promise.withResolvers<CardStepAnswer>()
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    open.waiting.add(resolve)
    this.host.waitingChanged(place, script, true)
    // A command that waits for the owner, and the turn after it, belong to the same work on the step.
    const working = before?.request.sessionId === sessionId && !step.failed && (this.host.hasTurn(sessionId) || this.device?.waitsForApproval(sessionId))
    if (!working)
      this.host.tell(request, stepText(request))
    try {
      return await promise
    }
    finally {
      signal.removeEventListener('abort', stop)
      open.waiting.delete(resolve)
      this.host.waitingChanged(place, script, false)
    }
  }
}
