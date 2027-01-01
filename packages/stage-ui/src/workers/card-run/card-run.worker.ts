import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten'

import type { CardRunOutcome, CardRunStart } from './card-run-events'

import { defineInvoke, defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/webworkers/worker'
import { errorMessageFrom } from '@moeru/std'
import { getQuickJS } from 'quickjs-emscripten'

import { describeScriptError, evaluateModule } from '../../libs/bubble-cards/script'
import { callCardRunHelper, startCardRun } from './card-run-events'

/**
 * Gives the function that starts a script with its helpers. Each helper returns a promise, and a helper that fails throws
 * in the script. The host function leaves the global scope before the module evaluates, so the module sees only the
 * helpers of its kind.
 */
const STARTER = `(() => {
  const call = globalThis.__host
  delete globalThis.__host
  const host = async (helper, args, content) => {
    let bytes = content
    if (ArrayBuffer.isView(content))
      bytes = content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength)
    const outcome = JSON.parse(await call(helper, JSON.stringify(args), bytes))
    if ('error' in outcome)
      throw new Error(outcome.error)
    return outcome.value
  }
  // A script can run two steps at once, so each local call has a number.
  let steps = 0
  const isBytes = content => ArrayBuffer.isView(content) || content instanceof ArrayBuffer
  const helpers = {
    card: {
      show: (patch, text) => host('show', [patch ?? {}, text]),
      ask: prompt => host('ask', [prompt]),
      fetch: request => host('fetch', [typeof request === 'string' ? { url: request } : request]),
      hear: names => host('hear', [[names].flat()]),
      local: (name, input, onStart) => {
        const call = ++steps
        let over = false
        const done = host('local', [name, input ?? null, call]).finally(() => { over = true })
        const hear = async () => {
          while (!over) {
            await host('stepStart', [call])
            await onStart()
          }
        }
        if (onStart)
          hear().catch(() => {})
        return done
      },
      files: {
        write: (name, content) => isBytes(content) ? host('writeFile', [name], content) : host('writeFile', [name, String(content)]),
        read: name => host('readFile', [name]),
      },
    },
    local: {
      call: (tool, args) => host('call', [tool, args ?? {}]),
    },
  }
  return async (exports, path, input, kind) => {
    const run = JSON.parse(path).reduce((value, key) => value?.[key], exports)
    if (typeof run !== 'function')
      throw new Error('The module has no function at ' + JSON.parse(path).join('.') + '.')
    return JSON.stringify({ value: await run({ ...JSON.parse(input), ...helpers[kind] }) })
  }
})()`

const { context } = createContext()
const callHelper = defineInvoke(context, callCardRunHelper)

function describeError(vm: QuickJSContext, error: QuickJSHandle) {
  return describeScriptError(error.consume(handle => vm.dump(handle)))
}

async function run({ module, name, path, input, kind }: CardRunStart): Promise<CardRunOutcome> {
  const quickjs = await getQuickJS()
  // The runtime has no limit of time or memory, because a script can compute for long, for example a song. The worker
  // keeps that off the thread of the chat, and its end stops the script.
  const runtime = quickjs.newRuntime()
  const vm = runtime.newContext()

  /** Runs the code of the script that waited for a promise. */
  function runJobs() {
    const ran = runtime.executePendingJobs()
    if (ran.error)
      console.warn('[cards] A job of a script failed:', describeError(vm, ran.error))
  }

  vm.newFunction('__host', (helper, args, content) => {
    const request = {
      helper: vm.getString(helper),
      args: vm.getString(args),
      // The bytes live in the memory of QuickJS, so the main thread gets a copy.
      ...(content && vm.typeof(content) === 'object' ? { bytes: vm.getArrayBuffer(content).consume(bytes => bytes.value.slice().buffer) } : {}),
    }
    const answer = vm.newPromise()
    void callHelper(request)
      .catch((error: unknown) => JSON.stringify({ error: errorMessageFrom(error) ?? 'The helper did not answer.' }))
      .then((text) => {
        vm.newString(text).consume(handle => answer.resolve(handle))
        runJobs()
      })
    return answer.handle
  }).consume(host => vm.setProp(vm.global, '__host', host))

  const start = vm.unwrapResult(vm.evalCode(STARTER, 'starter.js'))
  const exports = evaluateModule(runtime, vm, module, name)
  const handles = [exports, vm.newString(JSON.stringify(path)), vm.newString(input), vm.newString(kind)]
  const running = vm.unwrapResult(vm.callFunction(start, vm.undefined, ...handles))
  const settled = vm.resolvePromise(running)
  runJobs()
  const result = await settled
  if (result.error)
    return { error: describeError(vm, result.error) }
  return JSON.parse(vm.getString(result.value)) as CardRunOutcome
}

// The worker ends after its script, so nothing here frees the runtime.
defineInvokeHandler(context, startCardRun, start => run(start).catch((error: unknown) => ({ error: errorMessageFrom(error) ?? 'The script did not run.' })))
