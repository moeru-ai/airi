import type { EmptyReason, Fault, OperationResult, Recall, RecallResult } from './contracts'
import type { Notice, OwnerSample, WorkerConfig } from './protocol'
import type { Embedder } from './vectors'

import process from 'node:process'

import { PerformanceObserver } from 'node:perf_hooks'
import { getHeapStatistics } from 'node:v8'

import { errorMessageFrom } from '@moeru/std'

import { closesOwnerOnFailure } from './contracts'
import { openEmbedder } from './embedding'
import { planM3Recall, recallDecision } from './m3-intent'
import { cancel, channel, command, initialize, monotonicNow, notice, packet } from './protocol'
import { Store } from './store'

const pipe = channel()
let config: WorkerConfig | undefined
let store: Store | undefined
let embedder: Embedder | undefined
let profile: typeof import('./intelligence-profile.mjs') | undefined
let tokenizer: ReturnType<NonNullable<typeof profile>['loadProfile']> | undefined
let activeId = 0
let lastId = 0
let memorySampleAt = -Infinity
let cancelled = false
let recallCount = 0
let tracingRecall = false
let gcEvents = 0
let gcDuration = 0
let activeFault: Fault | undefined
let forming = false

async function recallM3(input: Recall, owner: Store, activeProfile: NonNullable<typeof profile>, activeTokenizer: NonNullable<typeof tokenizer>, activeEmbedder: Embedder, check: () => void, workUntil: number): Promise<RecallResult> {
  const plan = planM3Recall(input)
  let result: RecallResult | undefined
  if (plan.intent === 'none' || plan.intent === 'mutation') {
    result = { status: 'intentional-abstention' }
  }
  else if (plan.clarify) {
    result = { status: 'no-relevant-evidence' }
  }
  else if (plan.lookup) {
    const proof = plan.history
      ? owner.formationHistoricalRecall(input, plan.lookup, plan.history, check)
      : owner.formationRecall({ ...input, query: plan.lookup }, check)
    if (proof)
      result = activeProfile.captureFormation(input, proof, activeTokenizer, check, config?.profile?.trace)
  }
  else if (plan.topic) {
    result = activeProfile.captureFormation(input, owner.topicRecall(input, plan.topic, check), activeTokenizer, check, config?.profile?.trace)
  }
  else if (plan.episode) {
    const proof = owner.registeredEpisodeRecall(input, plan.episode, () => {
      phase('episode')
      check()
    })
    if (proof)
      result = activeProfile.captureFormation(input, proof, activeTokenizer, check, config?.profile?.trace, 'episode')
  }
  if (!result) {
    const episode = owner.formationEpisodeLookup(input, check)
    const request = plan.intent === 'historical' && input.v5 && !input.v5.history
      ? { ...input, v5: { ...input.v5, history: {} } }
      : input
    result = episode
      ? activeProfile.captureFormationEpisode(input, episode, activeTokenizer, check, config?.profile?.trace)
      : await activeProfile.recallV5(request, owner.catalog(request, activeEmbedder, phase), check, phase, activeTokenizer, config?.profile?.trace, workUntil)
  }
  check()
  return { ...result, decision: recallDecision(plan, result) }
}
const faults: Partial<Record<Fault, string>> = {
  'native-hold': 'native',
  'fts-hold': 'fts',
  'interpret-hold': 'interpret',
  'hydrate-hold': 'hydrate',
  'validation-hold': 'validation',
  'packing-hold': 'packing',
  'authorization-hold': 'authorization',
  'episode-hold': 'episode',
  'serialize-hold': 'serialize',
}
const hold = new Int32Array(new SharedArrayBuffer(4))

function publish(value: Notice): void {
  process.send?.(packet(notice, value), (error) => {
    if (error)
      process.exit(1)
  })
}

function phase(name: string): void {
  if (!config)
    return
  if (!activeId) {
    if (config.diagnostics)
      publish({ type: 'startup-sample', generation: config.generation, phase: name, sample: ownerSample() })
    return
  }
  if (activeFault || name === 'cancel-acknowledged' || tracingRecall)
    publish({ type: 'phase', generation: config.generation, id: activeId, phase: name })
  if (activeFault === 'fts-hold' && name === 'fts')
    store?.runSqliteCancellationProbe()
  else if (activeFault && faults[activeFault] === name)
    Atomics.wait(hold, 0, 0, forming ? 1000 : 600)
}

function ownerSample(): OwnerSample {
  const heap = getHeapStatistics()
  return {
    memory: process.memoryUsage(),
    cpu: process.cpuUsage(),
    heap: { used: heap.used_heap_size, total: heap.total_heap_size, physical: heap.total_physical_size, external: heap.external_memory },
    garbageCollection: { events: gcEvents, durationMs: gcDuration },
  }
}

function sampleMemory(): OwnerSample | undefined {
  if (!config?.diagnostics)
    return
  const now = performance.now()
  if (now - memorySampleAt < 1000)
    return
  memorySampleAt = now
  return ownerSample()
}

async function close(): Promise<void> {
  const current = store
  const currentEmbedder = embedder
  store = undefined
  embedder = undefined
  try {
    await currentEmbedder?.close()
  }
  finally {
    current?.close()
  }
}

pipe.context.once(initialize, async ({ body }) => {
  if (!body || process.versions.node !== '26.12.1')
    return process.exit(2)
  config = body
  if (config.diagnostics) {
    new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) {
        gcEvents++
        gcDuration += entry.duration
      }
    }).observe({ entryTypes: ['gc'] })
  }
  phase('runtime-loaded')
  try {
    if (config.profile) {
      if (!config.assets)
        throw new Error('native-profile-requires-embedding')
      // eslint-disable-next-line no-restricted-syntax -- Use the pinned native ESM entry and its declaration.
      profile = await import('./intelligence-profile.mjs')
      phase('interpreter-loaded')
      tokenizer = profile.loadProfile()
      phase('packing-ready')
    }
    store = new Store(config.directory, config.generation, config.keyMode, Boolean(config.profile))
    phase('sqlite-ready')
    if (config.assets) {
      embedder = await openEmbedder(config.assets, phase)
      if (config.profile)
        await embedder.embed('Synthetic tokenizer readiness.', 'query')
    }
    phase('native-warmup-complete')
    publish({ type: 'ready', generation: config.generation, state: store.state() })
  }
  catch {
    await close().catch(() => undefined)
    process.exit(3)
  }
})

pipe.context.on(cancel, ({ body }) => {
  if (body?.generation !== config?.generation || body?.id !== activeId)
    return
  cancelled = true
  phase('cancel-acknowledged')
})

pipe.context.on(command, async ({ body }) => {
  const owner = store
  if (!body || !owner || !config || body.generation !== config.generation || body.id <= lastId || activeId)
    return
  const { id, operation, generation, workUntil } = body
  activeId = id
  lastId = id
  forming = operation.type === 'formation-step'
  activeFault = config.faults && 'fault' in operation ? operation.fault : undefined
  tracingRecall = operation.type === 'recall' && Boolean(config.profile?.trace) && ++recallCount <= 4
  cancelled = false
  const check = () => {
    if (cancelled)
      throw new Error('cancelled')
    if (monotonicNow() >= workUntil)
      throw new Error('deadline')
  }
  try {
    let value: OperationResult
    switch (operation.type) {
      case 'recall':
        check()
        if (activeFault === 'crash')
          process.exit(4)
        if (operation.input.v5) {
          const failure = owner.recallFailure(operation.input)
          if (failure) {
            value = { status: failure }
          }
          else if (!profile || !tokenizer || !embedder) {
            value = { status: 'worker-unavailable' }
          }
          else if (operation.input.v5.m3) {
            value = await recallM3(operation.input, owner, profile, tokenizer, embedder, check, workUntil)
          }
          else {
            const formed = owner.formationRecall(operation.input, check)
            const episode = formed ? undefined : owner.formationEpisodeLookup(operation.input, check)
            if (formed)
              value = profile.captureFormation(operation.input, formed, tokenizer, check, config.profile?.trace)
            else if (episode)
              value = profile.captureFormationEpisode(operation.input, episode, tokenizer, check, config.profile?.trace)
            else
              value = await profile.recallV5(operation.input, owner.catalog(operation.input, embedder, phase), check, phase, tokenizer, config.profile?.trace, workUntil)
          }
        }
        else {
          value = await owner.recall(operation.input, embedder, check, phase)
        }
        phase('serialize')
        check()
        break
      case 'formation-admit': {
        check()
        const receipt = owner.formationAdmit(operation.input)
        value = { state: owner.state(), receipt }
        break
      }
      case 'formation-pause': {
        check()
        const receipt = owner.formationPause(operation.input)
        value = { state: owner.state(), receipt }
        break
      }
      case 'formation-control': {
        check()
        const receipt = owner.formationControl(operation.input)
        value = { state: owner.state(), receipt }
        break
      }
      case 'formation-reconcile': {
        check()
        value = { state: owner.state(), receipt: owner.formationReconcile(operation.input, activeFault === 'transaction-crash' ? () => process.exit(5) : undefined) }
        break
      }
      case 'formation-receipt':
        value = { state: owner.state(), receipt: owner.formationReceipt(operation.input) }
        break
      case 'formation-step': {
        check()
        const receipt = await owner.formationStep(embedder, () => {
          phase('native')
          check()
        }, activeFault === 'transaction-crash' ? () => process.exit(5) : undefined)
        value = { state: owner.state(), receipt }
        break
      }
      case 'formation-status':
        value = { state: owner.state(), receipt: owner.formationStatus(operation.operation) }
        break
      case 'formation-epochs':
        value = { state: owner.state(), epochs: owner.formationEpochs(operation.scope) }
        break
      case 'history-index-step': {
        const historyIndexed = await owner.historyIndexStep(operation.scope, embedder, check)
        value = { state: owner.state(), historyIndexed }
        break
      }
      case 'formation-health':
        value = { state: owner.state(), formation: owner.formationHealth() }
        break
      case 'write':
        value = await owner.write(operation.scope, operation.input, embedder, operation.promote, activeFault === 'transaction-crash' ? () => process.exit(5) : undefined)
        break
      case 'forget':
        value = owner.forget(operation.scope, operation.item)
        break
      case 'vault-read':
        value = { local: owner.readLocal(operation.scope, operation.item) }
        break
      case 'policy':
        value = owner.changePolicy(operation.globalEnabled)
        break
      case 'route':
        value = owner.changeRoute()
        break
      case 'audit':
        value = owner.audit(operation.rebuild)
        break
      case 'backup':
        value = owner.backup(operation.name)
        break
      case 'restore':
        value = owner.restore(operation.name)
        break
      case 'management': {
        check()
        const interrupt = activeFault === 'transaction-crash'
          ? () => process.exit(5)
          : activeFault === 'transaction-failure'
            ? () => { throw new Error('transaction-failure') }
            : undefined
        value = { management: await owner.management(operation.input, embedder, check, interrupt), state: owner.state() }
        break
      }
      case 'shutdown':
        value = { state: owner.state() }
        await close()
        break
    }
    publish({ type: 'done', generation, id, value, sample: sampleMemory() })
    if (operation.type === 'shutdown')
      process.disconnect?.()
  }
  catch (error) {
    const reason = errorMessageFrom(error)
    if (operation.type === 'recall') {
      const status: EmptyReason = reason === 'deadline' || reason === 'cancelled'
        ? reason
        : operation.input.v5?.m3 && (reason === 'counting_failed' || reason === 'tokenizer_unavailable')
          ? 'token-authority-unavailable'
          : 'internal-failure'
      publish({ type: 'done', generation, id, value: { status }, sample: sampleMemory() })
    }
    else if (operation.type === 'management' && (reason === 'cancelled' || reason === 'deadline')) {
      publish({ type: 'done', generation, id, value: { state: owner.state(), management: { status: reason === 'cancelled' ? 'cancelled' : 'unavailable', reason, state: owner.state() } }, sample: sampleMemory() })
    }
    else {
      const known = reason && /^[a-z-]{1,72}$/u.test(reason) ? reason : 'internal-failure'
      publish({ type: 'failed', generation, id, reason: known })
      if (closesOwnerOnFailure(operation.type))
        process.exitCode = 6
      // Exercise a fatal notice before the owner finishes its shutdown.
      if (activeFault === 'transaction-failure')
        await new Promise<void>(resolve => setTimeout(resolve, 150))
    }
  }
  finally {
    activeId = 0
    activeFault = undefined
    tracingRecall = false
    if (process.exitCode === 6)
      process.disconnect?.()
  }
})

process.on('message', (frame: unknown) => {
  void pipe.receive(initialize, frame).catch(() => process.exit(2))
  void pipe.receive(command, frame).catch(() => process.exit(2))
  void pipe.receive(cancel, frame).catch(() => process.exit(2))
})
process.once('disconnect', () => {
  void close().then(() => process.exit(process.exitCode ?? 0), () => process.exit(6))
})
