import process from 'node:process'

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

// eslint-disable-next-line no-restricted-syntax -- The standalone Node service requires an explicit ESM extension.
import { openLocalMemory } from './local-memory.mjs'

// Only the application main process holds this child channel. No renderer commands reach it directly.
const lifetime = new AbortController()
const reads = new Map()
const approvals = new Map()
let runtime
let selected
let starting
let stopping
const sources = new Map()
let route = { protocol: 'chat', provider: 'local', model: 'local-byte-chat', tokenizer: 'bytes', endpoint: '' }
let attempt

let application = false

async function start({ release, profile, selection, port, application: ordinary }) {
  application = ordinary === true
  if (selection.disclosure && !application) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535)
      throw new Error('Missing provider binding')
    route.endpoint = `http://127.0.0.1:${port}/v1/chat/completions`
  }
  const { loadLocalMemory } = await import(pathToFileURL(release.entry).href)
  const { LocalMemory } = await loadLocalMemory()
  selected = selection
  runtime = openLocalMemory(LocalMemory, {
    root: release.root,
    profile,
    signal: lifetime.signal,
    selection: () => selected,
    committed(scope, turn) {
      const source = sources.get(turn)
      return source && isDeepStrictEqual(scope, source.event.scope) ? source : undefined
    },
    confirm: request => request.type === 'export'
      ? Array.from(approvals.values()).some(approval => isDeepStrictEqual(approval, request))
      : approvals.has(request.operation) && isDeepStrictEqual(approvals.get(request.operation), request),
    count: (target, body) => isDeepStrictEqual(route, target) ? Buffer.byteLength(body) : undefined,
    active: binding => binding.attempt === attempt,
    permits: target => selection.disclosure === true && isDeepStrictEqual(route, target),
  })
  await runtime.start()
  if (lifetime.signal.aborted)
    return
  return runtime.health()?.ready === true
}

function stop() {
  lifetime.abort()
  stopping ??= (async () => {
    await starting?.catch(() => {})
    await runtime?.stop()
    if (process.connected)
      process.disconnect()
  })()
  return stopping
}

async function run({ type, id, value }, report) {
  if (type === 'start' && !starting) {
    starting = start(value)
    return starting
  }
  if (!runtime || lifetime.signal.aborted)
    throw new Error('Inactive runtime')
  if (type === 'background') {
    runtime.startBackground(() => {
      void stop()
    })
    return true
  }
  if (type === 'health')
    return runtime.health()?.ready === true
  if (type === 'prepare' && selected.disclosure && !attempt) {
    const controller = new AbortController()
    reads.set(id, controller)
    attempt = randomUUID()
    try {
      if (application) {
        if (!value.route)
          return value.body
        route = value.route
      }
      const delivery = {
        route,
        turn: value.turn,
        query: value.query,
        attempt,
        request: id,
        window: 131072,
        outputReserve: value.reserve,
        mode: 'automatic',
        context: [],
        observedAt: Math.floor(performance.timeOrigin + performance.now()),
      }
      const prepare = runtime.transport(delivery, (_, init) => init.body, report)
      return await prepare(route.endpoint, { method: 'POST', body: value.body, signal: controller.signal })
    }
    finally {
      reads.delete(id)
      attempt = undefined
    }
  }
  if (type === 'ingest') {
    const turn = value.event.turn
    if (sources.has(turn) || sources.size >= 8)
      throw new Error('Formation queue full')
    sources.set(turn, value)
    try {
      return await runtime.ingest(turn)
    }
    finally {
      sources.delete(turn)
    }
  }
  if (type !== 'management' && type !== 'reconcile')
    throw new Error('Unknown memory action')
  if (!isDeepStrictEqual(selected.scope, value.scope))
    throw new Error('Scope changed')
  const approval = value.type === 'export' ? id : value.operation
  const mutation = type === 'reconcile' || value.confirmed === true
  if (mutation) {
    if (!approval || approvals.has(approval))
      throw new Error('Invalid confirmation')
    sources.clear()
    approvals.set(approval, value)
  }
  const controller = new AbortController()
  reads.set(id, controller)
  try {
    return type === 'reconcile'
      ? await runtime.reconcile(value)
      : await runtime.management(value, controller.signal)
  }
  finally {
    reads.delete(id)
    if (mutation)
      approvals.delete(approval)
  }
}

process.once('disconnect', () => {
  void stop()
})
process.on('message', async (message) => {
  if (message.type === 'stop')
    return stop()
  if (message.type === 'cancel')
    return reads.get(message.id)?.abort()
  try {
    // Keep the delivery status on the private host channel for diagnostics.
    let outcome
    const value = await run(message, (status) => {
      outcome = status
    })
    if (process.connected)
      process.send({ id: message.id, value, outcome })
  }
  catch {
    if (process.connected)
      process.send({ id: message.id, failed: true })
  }
})
