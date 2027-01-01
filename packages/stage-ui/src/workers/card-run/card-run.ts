import type { CardRunOutcome, CardRunStart } from './card-run-events'

import { defineInvoke, defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/webworkers'
import { errorMessageFrom } from '@moeru/std'

import { callCardRunHelper, startCardRun } from './card-run-events'

/** Runs a helper of a script on the main thread. An error that it throws is thrown in the script. */
export type CardRunHelper = (helper: string, args: unknown[], bytes?: ArrayBuffer) => Promise<unknown>

/**
 * Runs one script of a recipe in a worker of its own, so it can compute for long while the chat goes on. `signal` stops it
 * at once, also in the middle of a loop, and the returned promise then rejects with the reason of the signal.
 */
export async function runCardScript(start: CardRunStart, help: CardRunHelper, signal: AbortSignal): Promise<CardRunOutcome> {
  signal.throwIfAborted()
  const worker = new Worker(new URL('./card-run.worker.ts', import.meta.url), { type: 'module' })
  const { context } = createContext(worker)
  defineInvokeHandler(context, callCardRunHelper, async ({ helper, args, bytes }) => {
    try {
      return JSON.stringify({ value: await help(helper, JSON.parse(args) as unknown[], bytes) })
    }
    catch (error) {
      return JSON.stringify({ error: errorMessageFrom(error) ?? `The helper "${helper}" failed.` })
    }
  })
  const stopped = Promise.withResolvers<never>()
  const stop = () => stopped.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([defineInvoke(context, startCardRun)(start), stopped.promise])
  }
  finally {
    signal.removeEventListener('abort', stop)
    worker.terminate()
  }
}
