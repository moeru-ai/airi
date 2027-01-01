import { defineInvokeEventa } from '@moeru/eventa'

/** What to run: one function of a module, with its input as JSON text. */
export interface CardRunStart {
  /** The source of the module. */
  module: string
  /** The file name of the module in the errors of the script. */
  name: string
  /** The keys from the exports to the function, for example `['runs', 'play']`. */
  path: string[]
  /** The JSON of an object. The function gets its fields with the helpers of `kind` in one argument. */
  input: string
  /**
   * The helpers that the function gets. `card`: a script of a card, which reaches the card, the model, the network, the
   * folder of the recipe, and the steps of this computer. `local`: a step of this computer, which calls its tools.
   */
  kind: 'card' | 'local'
}

/** What a run returned, or the error that ended it. */
export type CardRunOutcome = { value?: unknown } | { error: string }

/** Runs a script in the worker. Each worker runs one script, so the end of the worker stops it. */
export const startCardRun = defineInvokeEventa<CardRunOutcome, CardRunStart>('eventa:card-run:start')

/**
 * A helper that the script called, for the main thread. `args` and the answer, a `CardRunOutcome`, are JSON text, because
 * both pass through QuickJS as text. `bytes` holds the content of a file that the script writes.
 */
export const callCardRunHelper = defineInvokeEventa<string, { helper: string, args: string, bytes?: ArrayBuffer }>('eventa:card-run:helper')
