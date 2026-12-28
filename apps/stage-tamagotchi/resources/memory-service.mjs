import process from 'node:process'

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
let source

async function start({ release, profile, selection }) {
  const { loadLocalMemory } = await import(pathToFileURL(release.entry).href)
  const { LocalMemory } = await loadLocalMemory()
  selected = selection
  runtime = openLocalMemory(LocalMemory, {
    root: release.root,
    profile,
    signal: lifetime.signal,
    selection: () => selected,
    committed: (scope, turn) => source?.event.turn === turn && isDeepStrictEqual(scope, source.event.scope) ? source : undefined,
    confirm: request => request.type === 'export'
      ? Array.from(approvals.values()).some(approval => isDeepStrictEqual(approval, request))
      : approvals.has(request.operation) && isDeepStrictEqual(approvals.get(request.operation), request),
    // No provider transport is authorized in the management service.
    count: () => undefined,
    active: () => false,
    permits: () => false,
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

async function run({ type, id, value }) {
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
  if (type === 'ingest') {
    source = value
    try {
      return runtime.ingest(source.event.turn)
    }
    finally {
      source = undefined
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
    const value = await run(message)
    if (process.connected)
      process.send({ id: message.id, value })
  }
  catch {
    if (process.connected)
      process.send({ id: message.id, failed: true })
  }
})
