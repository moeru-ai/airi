import type { ChildProcess } from 'node:child_process'

import type { Audit, Authority, EmptyReason, Fault, MutationResult, Operation, OperationResult, Recall, RecallContext, RecallResult, Revision, Scope, State } from './contracts'
import type { Assets } from './embedding'
import type { FormationAdmission, FormationControl, FormationHealth, FormationReceipt, FormationScope } from './formation-contract'
import type { FormationPause } from './formation-lifecycle'
import type { FormationReceiptQuery, FormationReconcile } from './formation-reconcile'
import type { ManagementRequest, ManagementResult } from './management-contract'
import type { Notice, OwnerSample, WorkerConfig } from './protocol'
import type { KeyMode } from './vault'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { is } from 'valibot'

import { authorityFailure, closesOwnerOnFailure, isMemoryScope, recallSchema } from './contracts'
import { formationAdmissionSchema, formationControlSchema, formationLimits } from './formation-contract'
import { formationPauseSchema } from './formation-lifecycle'
import { formationReceiptQuerySchema, formationReconcileSchema } from './formation-reconcile'
import { managementLimits, managementRequestSchema, managementResultSchema } from './management-contract'
import { cancel, channel, command, initialize, monotonicNow, notice, packet } from './protocol'

interface Timeline {
  at: number
  elapsedMs: number
  generation: number
  id: number
  phase: string
  sample?: OwnerSample
  timing?: { deadline: number, workUntil: number, callerUntil: number }
}

interface Pending {
  id: number
  operation: Operation
  delivered: boolean
  resolve: (value: OperationResult) => void
  reject: (error: Error) => void
  watchdog: ReturnType<typeof setTimeout>
  caller?: ReturnType<typeof setTimeout>
  callerUntil?: number
  emptyReason?: EmptyReason
  failureReason?: string
  removeAbort?: () => void
  done: Promise<void>
  release: () => void
}

const continuationReserveMs = 30
const failureWindowMs = 30_000
const ownerFailureLimit = 3

function defer<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept
    reject = refuse
  })
  return { promise, resolve, reject }
}

/** One process owns SQLite and blocking native work. */
export class MemoryOwner {
  #options: Omit<WorkerConfig, 'generation'>
  #child?: ChildProcess
  #state?: State
  #startup?: ReturnType<typeof defer<void>>
  #exit?: Promise<void>
  #pending?: Pending
  #generation = 0
  #sequence = 0
  #closing = false
  #shutdown?: Promise<void>
  #authoritySuspended = false
  #ownerFailures: number[] = []
  #recoveryUntil = 0
  #mutating = false
  #reconciling = false
  #nodeExecutable: string
  #waitingForDrain = false
  #timeline: Timeline[] = []
  #ownerSample?: OwnerSample
  #observed?: (event: Timeline) => void
  #started = performance.now()

  constructor(name: string, options: { keyMode?: KeyMode, assets?: Assets, faults?: true, observe?: (event: Timeline) => void, profile?: WorkerConfig['profile'], catalogRoot: string, nodeExecutable?: string }) {
    if (!/^(?:application|development)-[\w-]{1,64}$/u.test(name))
      throw new Error('invalid-memory-slot')
    if (name.startsWith('application-') && (options.keyMode === 'development' || options.faults))
      throw new Error('invalid-application-options')
    const selectedRoot = options.catalogRoot
    if (!isAbsolute(selectedRoot) || (options.nodeExecutable && !isAbsolute(options.nodeExecutable)))
      throw new Error('invalid-runtime-path')
    this.#nodeExecutable = options.nodeExecutable ?? process.execPath
    const rootPath = resolve(selectedRoot)
    mkdirSync(rootPath, { recursive: true })
    const directory = join(rootPath, name)
    mkdirSync(directory, { recursive: true })
    if (realpathSync(directory).toLowerCase() !== join(realpathSync(rootPath), name).toLowerCase()
      || realpathSync(rootPath).toLowerCase() !== rootPath.toLowerCase()
      || (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(directory))) {
      throw new Error('invalid-memory-directory')
    }
    this.#options = { directory, keyMode: options.keyMode ?? 'windows-current-user', assets: options.assets, faults: options.faults, diagnostics: options.observe ? true : undefined, profile: options.profile }
    this.#observed = options.observe
  }

  get directory(): string { return this.#options.directory }

  health() {
    return {
      ready: Boolean(this.#state && !this.#authoritySuspended && !this.#reconciling),
      recoveryBlocked: monotonicNow() < this.#recoveryUntil,
      generation: this.#generation,
      pid: this.#child?.pid,
      queueDepth: Number(Boolean(this.#pending)) + Number(this.#mutating && this.#pending?.operation.type === 'recall') + Number(this.#waitingForDrain),
      memory: this.#ownerSample?.memory,
      ownerSample: this.#ownerSample,
      timeline: [...this.#timeline],
    }
  }

  /** Admit one owner per slot. Recovery starts only after the old process exits. */
  async start(): Promise<void> {
    if (this.#closing)
      throw new Error('memory-closed')
    if (this.#startup)
      return this.#startup.promise
    if (this.#state && this.#child)
      return
    if (monotonicNow() < this.#recoveryUntil)
      throw new Error('memory-recovery-cooldown')
    if (this.#child) {
      await this.#exit
      return this.start()
    }
    if (this.#nodeExecutable === process.execPath && process.versions.node !== '26.12.1')
      throw new Error('unqualified-memory-node')

    const generation = ++this.#generation
    const launch = this.#startup = defer<void>()
    const pipe = channel()
    const entry = fileURLToPath(new URL('./worker-bootstrap.mjs', import.meta.url))
    const child = spawn(this.#nodeExecutable, ['--max-old-space-size=40', '--max-semi-space-size=1', '--optimize-for-size', '--regexp-interpret-all', entry], {
      cwd: this.directory,
      env: { SystemRoot: process.env.SystemRoot, TEMP: this.directory, TMP: this.directory, NODE_DISABLE_COMPILE_CACHE: '1' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      windowsHide: true,
    })
    this.#child = child
    this.#observe(0, 'owner-started')
    const exited = defer<void>()
    this.#exit = exited.promise
    const startupTimeout = setTimeout(() => child.kill('SIGKILL'), 9000)
    let becameReady = false

    pipe.context.on(notice, ({ body }) => {
      if (!body || body.generation !== generation || this.#child !== child)
        return
      if (body.type === 'ready') {
        if (becameReady || body.state.generation !== generation)
          return
        becameReady = true
        clearTimeout(startupTimeout)
        this.#startup = undefined
        this.#state = body.state
        this.#authoritySuspended = this.#mutating || this.#closing
        this.#observe(0, 'owner-ready')
        launch.resolve()
        return
      }
      if (body.type === 'startup-sample') {
        if (!becameReady && this.#options.diagnostics) {
          this.#ownerSample = body.sample
          this.#observe(0, body.phase, generation, body.sample)
        }
        return
      }
      this.#accept(body)
    })
    child.on('message', (frame: unknown) => {
      void pipe.receive(notice, frame).catch(() => child.kill('SIGKILL'))
    })
    child.once('error', () => child.kill('SIGKILL'))
    child.once('close', () => {
      clearTimeout(startupTimeout)
      this.#startup = undefined
      this.#child = undefined
      this.#state = undefined
      this.#ownerSample = undefined
      const pending = this.#pending
      if (pending)
        this.#end(pending, pending.operation.type === 'recall' ? { status: 'worker-unavailable' } : undefined, pending.failureReason)
      this.#observe(0, 'owner-exit-confirmed')
      this.#observe(0, 'sqlite-owner-released')
      exited.resolve()
      launch.reject(new Error('worker-unavailable'))
      pipe.context.abort()
      if (!this.#closing) {
        const at = monotonicNow()
        this.#ownerFailures = this.#ownerFailures.filter(failure => at - failure < failureWindowMs)
        this.#ownerFailures.push(at)
        if (this.#ownerFailures.length >= ownerFailureLimit) {
          this.#recoveryUntil = at + failureWindowMs
          this.#observe(0, 'recovery-suspended')
        }
        else if (becameReady) {
          void this.start().catch(() => undefined)
        }
      }
    })
    child.send(packet(initialize, { ...this.#options, generation }), (error) => {
      if (error)
        child.kill('SIGKILL')
    })
    return launch.promise
  }

  /** Scope and epochs come from the owner. Callers supply a trusted turn. */
  async recall(context: RecallContext, request: Omit<Recall, 'authority'>, signal?: AbortSignal, fault?: Fault): Promise<RecallResult> {
    if (!isMemoryScope(context.scope) || context.scope.character === '*')
      return { status: 'invalid-scope' }
    if (signal?.aborted)
      return { status: 'cancelled' }
    if (monotonicNow() >= context.deadline)
      return { status: 'deadline' }
    // One caller can wait briefly for background work or a management read. Preserve the caller deadline.
    const background = this.#pending
    if ((background?.operation.type === 'formation-step' || background?.operation.type === 'history-index-step'
      || (background?.operation.type === 'management' && !this.#reconciling)) && !this.#waitingForDrain) {
      await this.#waitForDrain(background, context.deadline, signal, 25)
      if (signal?.aborted)
        return { status: 'cancelled' }
      if (monotonicNow() >= context.deadline - continuationReserveMs)
        return { status: 'deadline' }
    }
    const state = this.#state
    if (!state || !this.#child?.connected)
      return { status: 'worker-unavailable' }
    if (this.#authoritySuspended || this.#reconciling || this.#waitingForDrain)
      return { status: 'overload' }

    const authority: Authority = { ...context, ...state }
    const previous = this.#pending
    if (previous) {
      // Only one caller can wait for an expired request to leave the native owner.
      if (previous.emptyReason !== 'deadline')
        return { status: 'overload' }
      await this.#waitForDrain(previous, context.deadline, signal)
      if (signal?.aborted)
        return { status: 'cancelled' }
      const failure = this.authorize(authority)
      if (failure)
        return { status: failure }
      if (this.#pending || !this.#child?.connected)
        return { status: 'overload' }
    }
    const input = { ...request, authority }
    if (!is(recallSchema, input))
      return { status: 'invalid-scope' }
    const operation = { type: 'recall', input, fault } as const
    return await this.#submit(operation, signal) as RecallResult
  }

  /** Receipts are fenced immediately on accepted mutation intent, including while SQLite is busy. */
  authorize(authority: Authority): EmptyReason | undefined {
    if (!this.#state || this.#closing)
      return 'worker-unavailable'
    if (this.#authoritySuspended || this.#reconciling)
      return 'restricted'
    return authorityFailure(authority, this.#state)
  }

  write(scope: Scope, input: Revision, options: { promote?: true, fault?: 'transaction-crash' } = {}): Promise<MutationResult> {
    return this.#mutate({ type: 'write', scope, input, ...options }) as Promise<MutationResult>
  }

  async formationAdmit(input: FormationAdmission): Promise<FormationReceipt> {
    if (!is(formationAdmissionSchema, input) || Buffer.byteLength(input.content) > formationLimits.sourceBytes)
      return { status: 'rejected', reason: 'invalid-source' }
    if (this.#pending || this.#mutating || this.#reconciling)
      throw new Error('memory-overload')
    const result = await this.#mutate({ type: 'formation-admit', input }, false)
    if (!('receipt' in result))
      throw new Error('invalid-formation-result')
    return result.receipt
  }

  async formationPause(input: FormationPause): Promise<FormationReceipt> {
    if (!is(formationPauseSchema, input))
      return { status: 'rejected', reason: 'invalid-control' }
    const result = await this.#mutate({ type: 'formation-pause', input })
    if (!('receipt' in result))
      throw new Error('invalid-formation-result')
    return result.receipt
  }

  async formationControl(input: FormationControl): Promise<FormationReceipt> {
    if (!is(formationControlSchema, input))
      return { status: 'rejected', reason: 'invalid-control' }
    const result = await this.#mutate({ type: 'formation-control', input })
    if (!('receipt' in result))
      throw new Error('invalid-formation-result')
    return result.receipt
  }

  /** The host retains its durable outbox until the confirmed owner receipt arrives. */
  async formationReconcile(input: FormationReconcile, fault?: 'transaction-crash'): Promise<FormationReceipt> {
    if (!is(formationReconcileSchema, input))
      return { status: 'rejected', reason: 'invalid-control' }
    if (this.#closing || this.#reconciling)
      throw new Error('memory-overload')
    this.#reconciling = true
    try {
      const pending = this.#pending
      if (pending) {
        if (pending.operation.type === 'recall')
          this.#cancel(pending, 'restricted')
        await pending.done
        await Promise.resolve()
      }
      if (this.#closing)
        throw new Error('memory-closed')
      const result = await this.#mutate({ type: 'formation-reconcile', input, fault })
      if (!('receipt' in result))
        throw new Error('invalid-formation-result')
      return result.receipt
    }
    finally {
      this.#reconciling = false
    }
  }

  async formationReceipt(input: FormationReceiptQuery): Promise<FormationReceipt> {
    if (!is(formationReceiptQuerySchema, input))
      return { status: 'rejected', reason: 'invalid-scope' }
    const result = await this.#mutate({ type: 'formation-receipt', input }, false)
    if (!('receipt' in result))
      throw new Error('invalid-formation-result')
    return result.receipt
  }

  async formationStep(fault?: 'transaction-crash' | 'native-hold'): Promise<FormationReceipt> {
    if (this.#pending || this.#mutating || this.#reconciling)
      throw new Error('memory-overload')
    const result = await this.#mutate({ type: 'formation-step', fault })
    if (!('receipt' in result))
      throw new Error('invalid-formation-result')
    return result.receipt
  }

  async formationStatus(operation: string): Promise<FormationReceipt> {
    const result = await this.#mutate({ type: 'formation-status', operation }, false)
    if (!('receipt' in result))
      throw new Error('invalid-formation-result')
    return result.receipt
  }

  async historyIndexStep(scope: Scope): Promise<boolean> {
    if (this.#pending || this.#mutating || this.#reconciling)
      throw new Error('memory-overload')
    const result = await this.#mutate({ type: 'history-index-step', scope })
    if (!('historyIndexed' in result))
      throw new Error('invalid-history-index-result')
    return result.historyIndexed
  }

  async formationEpochs(scope: FormationScope): Promise<{ authorizationEpoch: number, consentEpoch: number, enabled: boolean, paused: boolean }> {
    const result = await this.#mutate({ type: 'formation-epochs', scope }, false)
    if (!('epochs' in result))
      throw new Error('invalid-formation-result')
    return result.epochs
  }

  async formationHealth(): Promise<FormationHealth> {
    const result = await this.#mutate({ type: 'formation-health' }, false)
    if (!('formation' in result))
      throw new Error('invalid-formation-result')
    return result.formation
  }

  /** The main process attests the active scope and explicit user confirmation. */
  async management(input: ManagementRequest, signal?: AbortSignal, fault?: 'transaction-crash' | 'transaction-failure'): Promise<ManagementResult> {
    if (!is(managementRequestSchema, input))
      return { status: 'rejected', reason: 'invalid-management-request' }
    if (signal?.aborted)
      return { status: 'cancelled' }
    const mutation = input.type === 'correct' || input.type === 'forget' || input.type === 'set-recall'
    const background = this.#pending?.operation.type
    const drainable = background === 'formation-step' || background === 'history-index-step' || background === 'management'
    if (this.#closing || this.#reconciling || (this.#mutating && (!mutation || !drainable)))
      return { status: 'overload' }
    if (!mutation && (this.#pending || this.#waitingForDrain))
      return { status: 'overload' }
    let ownsSlot = false
    if (mutation) {
      this.#reconciling = true
      this.#authoritySuspended = true
    }
    try {
      const pending = this.#pending
      if (pending) {
        if (pending.operation.type === 'recall')
          this.#cancel(pending, 'restricted')
        else if (pending.operation.type === 'management')
          this.#cancel(pending, 'cancelled')
        await pending.done
        await Promise.resolve()
      }
      if (signal?.aborted)
        return { status: 'cancelled' }
      if (this.#closing || this.#mutating)
        return { status: 'overload' }
      this.#mutating = true
      ownsSlot = true
      await this.start()
      if (this.#pending)
        return { status: 'overload' }
      const value = await this.#submit({ type: 'management', input, fault }, mutation ? undefined : signal)
      if ('management' in value && is(managementResultSchema, value.management))
        return value.management
      if ('status' in value && value.status === 'cancelled')
        return { status: 'cancelled' }
      this.#state = undefined
      this.#child?.kill('SIGKILL')
      return { status: 'unavailable', reason: 'invalid-management-result' }
    }
    catch {
      return { status: 'unavailable', reason: 'owner-unavailable' }
    }
    finally {
      if (ownsSlot)
        this.#mutating = false
      if (mutation)
        this.#reconciling = false
      this.#authoritySuspended = this.#closing || this.#reconciling
    }
  }

  forget(scope: Scope, item: string): Promise<MutationResult> {
    return this.#mutate({ type: 'forget', scope, item }) as Promise<MutationResult>
  }

  changePolicy(globalEnabled: boolean): Promise<MutationResult> {
    return this.#mutate({ type: 'policy', globalEnabled }) as Promise<MutationResult>
  }

  changeRoute(): Promise<MutationResult> {
    return this.#mutate({ type: 'route' }) as Promise<MutationResult>
  }

  audit(rebuild?: true): Promise<Audit> {
    return this.#mutate({ type: 'audit', rebuild }, false) as Promise<Audit>
  }

  backup(name: string): Promise<MutationResult> {
    return this.#mutate({ type: 'backup', name }, false) as Promise<MutationResult>
  }

  restore(name: string): Promise<MutationResult> {
    return this.#mutate({ type: 'restore', name }) as Promise<MutationResult>
  }

  async readLocal(scope: Scope, item: string): Promise<Revision | undefined> {
    const result = await this.#mutate({ type: 'vault-read', scope, item }, false)
    return 'local' in result ? result.local : undefined
  }

  stop(): Promise<void> {
    return this.#shutdown ??= this.#stop()
  }

  async #stop(): Promise<void> {
    this.#closing = true
    this.#authoritySuspended = true
    const child = this.#child
    if (!child)
      return
    if (this.#pending?.operation.type === 'recall') {
      this.#cancel(this.#pending, 'cancelled')
      await this.#pending.done
    }
    if (this.#pending || !this.#state) {
      child.kill('SIGKILL')
    }
    else if (this.#child === child) {
      try {
        await this.#submit({ type: 'shutdown' })
      }
      catch {
        child.kill('SIGKILL')
      }
    }
    await this.#exit
  }

  async #mutate(operation: Operation, fence = true): Promise<OperationResult> {
    if (this.#closing || this.#mutating || (this.#reconciling && operation.type !== 'formation-reconcile')
      || (this.#pending && this.#pending.operation.type !== 'recall')) {
      throw new Error('memory-overload')
    }
    this.#mutating = true
    this.#authoritySuspended = fence
    try {
      const pending = this.#pending
      if (pending) {
        if (fence)
          this.#cancel(pending, operation.type === 'route' ? 'route-invalidation' : 'restricted')
        await pending.done
      }
      if (operation.type !== 'formation-step' || !this.#state || !this.#child?.connected)
        await this.start()
      return await this.#submit(operation)
    }
    finally {
      this.#mutating = false
      this.#authoritySuspended = this.#closing
    }
  }

  #submit(operation: Operation, signal?: AbortSignal): Promise<OperationResult> {
    const child = this.#child
    if (!child?.connected || !this.#state || this.#pending)
      return Promise.reject(new Error('worker-unavailable'))
    const id = ++this.#sequence
    const at = monotonicNow()
    const parent = defer<OperationResult>()
    const released = defer<void>()
    const formationBudget = operation.type === 'formation-step' || operation.type === 'history-index-step' ? formationLimits.stepMs : operation.type.startsWith('formation-') ? formationLimits.admissionMs : undefined
    const managementBudget = operation.type === 'management' ? managementLimits.workMs : undefined
    const managementWatchdog = operation.type === 'management' && operation.input.type === 'forget'
      ? managementLimits.forgetWatchdogMs
      : managementLimits.exitMs
    const watchdog = setTimeout(() => {
      this.#observe(id, 'watchdog-terminate')
      child.kill('SIGKILL')
    }, operation.type === 'recall' ? 320 : operation.type === 'shutdown' ? 1200 : managementBudget !== undefined ? managementWatchdog : formationBudget === undefined ? 20_000 : formationBudget + 200)
    const pending: Pending = { id, operation, watchdog, delivered: false, ...parent, done: released.promise, release: () => released.resolve() }
    this.#pending = pending
    let workUntil = at + (formationBudget ?? managementBudget ?? 20_000)
    if (operation.type === 'recall') {
      const deadline = operation.input.authority.deadline
      workUntil = Math.min(at + 120, deadline - 28)
      pending.callerUntil = deadline - continuationReserveMs
      if (at >= pending.callerUntil) {
        this.#end(pending, { status: 'deadline' })
        return parent.promise
      }
      pending.caller = setTimeout(() => {
        this.#observe(id, 'caller-timer-fired')
        this.#cancel(pending, 'deadline')
      }, pending.callerUntil - at)
      this.#observe(id, 'caller-dispatch', this.#generation, undefined, { deadline, workUntil, callerUntil: pending.callerUntil })
      if (signal) {
        const abort = () => this.#cancel(pending, 'cancelled')
        signal.addEventListener('abort', abort, { once: true })
        pending.removeAbort = () => signal.removeEventListener('abort', abort)
      }
    }
    if (operation.type === 'management' && signal) {
      const abort = () => this.#cancel(pending, 'cancelled')
      signal.addEventListener('abort', abort, { once: true })
      pending.removeAbort = () => signal.removeEventListener('abort', abort)
    }
    const writable = child.send(packet(command, { generation: this.#generation, id, operation, workUntil }), (error) => {
      if (error)
        child.kill('SIGKILL')
    })
    // A large message can fill the IPC buffer even when the worker accepts it.
    // The single pending slot prevents another submission until completion or confirmed exit.
    if (!writable && operation.type === 'recall')
      this.#observe(id, 'ipc-backpressure')
    if (signal?.aborted)
      this.#cancel(pending, 'cancelled')
    return parent.promise
  }

  #accept(body: Exclude<Notice, { type: 'ready' | 'startup-sample' }>): void {
    const pending = this.#pending
    if (!pending || pending.id !== body.id)
      return
    if (pending.callerUntil !== undefined && monotonicNow() >= pending.callerUntil)
      this.#cancel(pending, 'deadline')
    if (body.type === 'phase') {
      if (!pending.delivered || body.phase === 'cancel-acknowledged' || body.phase === 'onnx-return' || this.#options.profile?.trace)
        this.#observe(body.id, body.phase)
      return
    }
    if (pending.failureReason)
      return
    if (body.type === 'failed') {
      if (closesOwnerOnFailure(pending.operation.type)) {
        // Keep the pending operation and its watchdog until confirmed exit.
        // An uncertain durable mutation must invalidate previously prepared authority immediately.
        this.#state = undefined
        pending.failureReason = body.reason
        this.#observe(body.id, 'owner-authority-invalidated')
        this.#child?.kill('SIGKILL')
        return
      }
      this.#end(pending, undefined, body.reason)
      return
    }

    if (body.sample)
      this.#ownerSample = body.sample
    const value = body.value
    if ('state' in value && value.state.generation === this.#generation)
      this.#state = value.state
    if (!pending.delivered && pending.operation.type === 'recall' && 'status' in value && value.status === 'attachable') {
      const expected = pending.operation.input.authority
      const failure = this.authorize(expected)
      if (failure || JSON.stringify(value.authority) !== JSON.stringify(expected)) {
        this.#end(pending, { status: failure ?? 'internal-failure' })
        return
      }
    }
    this.#end(pending, value)
  }

  #cancel(pending: Pending, reason: EmptyReason): void {
    if (this.#pending !== pending || pending.delivered)
      return
    pending.delivered = true
    pending.emptyReason = reason
    clearTimeout(pending.caller)
    pending.removeAbort?.()
    const child = this.#child
    const generation = this.#generation
    this.#observe(pending.id, 'cancellation-requested', generation)
    pending.resolve({ status: reason })
    this.#observe(pending.id, 'caller-continued', generation)
    setImmediate(() => {
      if (this.#pending === pending && this.#child === child && child?.connected)
        child.send(packet(cancel, { generation, id: pending.id }), () => {})
    })
  }

  async #waitForDrain(previous: Pending, deadline: number, signal?: AbortSignal, maxWaitMs = 60): Promise<void> {
    const available = Math.min(maxWaitMs, deadline - monotonicNow() - continuationReserveMs)
    if (available <= 0)
      return
    this.#waitingForDrain = true
    const waiting = defer<void>()
    const resume = () => waiting.resolve()
    const timer = setTimeout(resume, available)
    signal?.addEventListener('abort', resume, { once: true })
    try {
      await Promise.race([previous.done, waiting.promise])
    }
    finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', resume)
      this.#waitingForDrain = false
    }
  }

  #end(pending: Pending, value?: OperationResult, reason = 'worker-unavailable'): void {
    if (pending.callerUntil !== undefined && monotonicNow() >= pending.callerUntil)
      this.#cancel(pending, 'deadline')
    clearTimeout(pending.watchdog)
    clearTimeout(pending.caller)
    pending.removeAbort?.()
    this.#pending = undefined
    this.#observe(pending.id, 'work-terminated')
    pending.release()
    if (pending.delivered)
      return
    if (value)
      pending.resolve(value)
    else
      pending.reject(new Error(reason))
    this.#observe(pending.id, 'caller-continued')
  }

  #observe(id: number, phase: string, generation = this.#generation, sample?: OwnerSample, timing?: Timeline['timing']): void {
    const now = performance.now()
    const event = { at: performance.timeOrigin + now, elapsedMs: now - this.#started, generation, id, phase, sample, timing }
    this.#timeline.push(event)
    if (this.#timeline.length > 192)
      this.#timeline.shift()
    const observed = this.#observed
    if (!observed)
      return
    const report = () => {
      try {
        observed(event)
      }
      catch {
        // The diagnostic consumer cannot interrupt owner cleanup.
      }
    }
    if (phase === 'owner-started')
      report()
    else
      setImmediate(report)
  }
}
