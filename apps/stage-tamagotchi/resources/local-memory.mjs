import process from 'node:process'

import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const now = () => performance.timeOrigin + performance.now()

/** Construct only in the pinned Node host. No renderer supplies callbacks, paths or scope. */
export function openLocalMemory(LocalMemory, { root, profile, selection, count, active, committed, confirm, permits, signal }) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node !== '26.12.1')
    throw new Error('Unsupported local memory host')
  const initial = structuredClone(selection())
  let pending
  let closed = false
  let timer
  let background
  let busy = 0
  let ticks = 0
  const current = () => !closed && !signal.aborted && isDeepStrictEqual(initial, selection())
  const owner = new LocalMemory({
    mode: 'application',
    catalogRoot: join(profile, 'local-memory'),
    nodeExecutable: process.execPath,
    assets: {
      runtime: join(root, 'node_modules', 'onnxruntime-node'),
      model: join(root, 'assets', 'e5-small.ort'),
      tokenizer: join(root, 'assets', 'e5-small.utok'),
    },
  }, {
    selection: () => current() ? initial : { ...initial, enabled: false },
    delivery: () => pending?.valid() ? pending.snapshot : undefined,
    count,
    committed: (scope, turn) => current() && isDeepStrictEqual(scope, initial.scope) ? committed(scope, turn) : undefined,
    confirm: request => current() && confirm(request) === true,
    permits: route => current() && permits(route) === true,
    dispatch(route, body) {
      const call = pending
      if (!call?.valid() || !permits(route) || !isDeepStrictEqual(route, call.snapshot.route) || now() >= call.snapshot.deadline)
        throw new Error('Expired memory delivery')
      call.send(body)
    },
  })

  async function foreground(run) {
    busy++
    try {
      // A background transaction suspends owner authority until the write finishes.
      if (background)
        await background
      if (!current())
        throw new Error('Selection expired while waiting for the worker')
      return await run()
    }
    finally {
      busy--
    }
  }

  return {
    async start() {
      await owner.start()
      if (!current()) {
        await owner.stop()
        throw new Error('Selection expired during startup')
      }
    },
    health: () => owner.health(),
    async stop() {
      clearTimeout(timer)
      closed = true
      pending = undefined
      await owner.stop()
    },
    management: (request, signal) => foreground(() => signal?.aborted ? { status: 'cancelled' } : owner.management(request, signal)),
    startBackground(onFailure) {
      if (timer || !current() || !initial.formation)
        return
      const schedule = () => {
        if (current())
          timer = setTimeout(tick, 1000)
      }
      async function tick() {
        if (!current())
          return
        if (!pending && !busy) {
          try {
            background = owner.formationStep()
            await background
            if (++ticks % 10 === 0 && !pending && !busy && current()) {
              background = owner.historyIndexStep()
              await background
            }
          }
          catch (error) {
            // A cancelled read can still occupy the worker until it drains.
            if (!(error instanceof Error) || error.message !== 'memory-overload') {
              if (current())
                onFailure()
              return
            }
          }
          finally {
            background = undefined
          }
        }
        schedule()
      }
      schedule()
    },
    reconcile: request => foreground(() => owner.reconcile(request)),
    formationStep: () => owner.formationStep(),
    historyIndexStep: () => owner.historyIndexStep(),
    ingest(turn) {
      if (!current() || !initial.formation)
        throw new Error('Formation unavailable')
      const source = committed(initial.scope, turn)
      if (!source || source.event.turn !== turn || !isDeepStrictEqual(source.event.scope, initial.scope))
        throw new Error('Missing committed source')
      return foreground(async () => {
        for (const wait of [25, 75, 150, 0]) {
          if (!current() || !isDeepStrictEqual(source, committed(initial.scope, turn)))
            throw new Error('Expired committed source')
          try {
            return await owner.ingest(structuredClone(source))
          }
          catch (error) {
            // The owner rejects overload before it starts an admission transaction.
            if (!wait || !(error instanceof Error) || error.message !== 'memory-overload')
              throw error
            await new Promise(resolve => setTimeout(resolve, wait))
          }
        }
      })
    },
    /** Bind one fetch to one trusted request. A retry must acquire fresh authority. */
    transport(delivery, send, report) {
      const binding = structuredClone(delivery)
      const permitted = () => current() && initial.enabled && initial.formation && initial.recall && initial.disclosure
        && permits(binding.route) && active(binding)
      let used = false
      return async (resource, init) => {
        const url = resource instanceof Request ? resource.url : String(resource)
        const cancellation = init?.signal ?? resource?.signal
        cancellation?.throwIfAborted()
        if (used || pending || !permitted() || url !== binding.route.endpoint
          || !['chat', 'responses', 'gemini'].includes(binding.route.protocol)
          || (init?.method ?? resource?.method) !== 'POST') {
          return send(resource, init)
        }
        used = true
        const deadline = now() + 150
        const timeout = AbortSignal.timeout(150)
        const bound = AbortSignal.any(cancellation ? [signal, cancellation, timeout] : [signal, timeout])
        let body = init?.body
        if (body === undefined && resource instanceof Request && !resource.bodyUsed
          && resource.headers.get('content-type')?.startsWith('application/json')) {
          const reader = resource.clone().body?.getReader()
          if (!reader)
            return send(resource, init)
          const cancel = () => {
            void reader.cancel().catch(() => {})
          }
          bound.addEventListener('abort', cancel, { once: true })
          try {
            const bytes = []
            let size = 0
            while (!bound.aborted) {
              const part = await reader.read()
              if (part.done)
                break
              size += part.value.byteLength
              if (size > 131072) {
                cancel()
                return send(resource, init)
              }
              bytes.push(part.value)
            }
            body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes))
          }
          catch {
            cancellation?.throwIfAborted()
            return send(resource, init)
          }
          finally {
            bound.removeEventListener('abort', cancel)
          }
        }
        cancellation?.throwIfAborted()
        if (bound.aborted || typeof body !== 'string' || Buffer.byteLength(body) > 131072 || pending || !permitted())
          return send(resource, init)
        const snapshot = { ...binding, body, deadline }
        let response
        let sent = false
        const call = {
          snapshot,
          valid: () => !sent && !bound.aborted && permitted() && pending === call,
          send(body) {
            sent = true
            response = send(resource, { ...init, body, redirect: 'error' })
          },
        }
        pending = call
        try {
          if (background) {
            // Keep the original deadline while the active write releases its authority fence.
            let waitTimer
            try {
              const timeout = new Promise((resolve) => {
                waitTimer = setTimeout(resolve, 25)
              })
              await Promise.race([background, timeout])
            }
            finally {
              clearTimeout(waitTimer)
            }
          }
          const result = !background && call.valid() ? await owner.deliver(bound) : 'overload'
          report?.(result)
        }
        catch (error) {
          if (sent && !response)
            throw error
        }
        finally {
          if (pending === call)
            pending = undefined
        }
        if (sent)
          return response
        cancellation?.throwIfAborted()
        return send(resource, init)
      }
    },
  }
}
