import type { ChildProcess } from 'node:child_process'

import type { FormationAdmission, FormationReceipt, FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { ManagementReply, ManagementRequest } from '@proj-airi/stage-shared/memory-management'
import type { LocalPolicy } from '@proj-airi/stage-shared/memory-policy'

import type { NativePartition, ProviderRoute } from './memory-host'

import process from 'node:process'

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { verifyMemoryRelease } from './memory-release'
import { memorySettings } from './memory-settings'

interface Installation {
  root: string
  digest: string
  service: string
  application?: boolean
  port?: number
  profile: string
}

interface Session {
  scope: FormationScope
  policy: LocalPolicy
  epoch: number
}

export class MemoryProcess {
  #child?: ChildProcess
  #ready = false
  #closed = false
  #exit?: Promise<void>
  #onFailure?: () => void
  #requests = new Map<string, (failed: boolean, value?: unknown) => void>()
  #installation: Installation
  #session: Session
  #signal: AbortSignal

  constructor(installation: Installation, session: Session, signal: AbortSignal) {
    this.#installation = installation
    this.#session = session
    this.#signal = signal
  }

  async start() {
    const { root, digest, service, profile } = this.#installation
    const release = await verifyMemoryRelease(root, digest)
    await mkdir(profile, { recursive: true })
    this.#signal.throwIfAborted()
    if (this.#closed || this.#child)
      throw new Error('Memory process cannot start twice')
    const child = this.#child = spawn(release.executable, [service], {
      windowsHide: true,
      cwd: profile,
      env: { SystemRoot: process.env.SystemRoot, TEMP: profile, TMP: profile, NODE_DISABLE_COMPILE_CACHE: '1' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    this.#exit = new Promise<void>((resolve) => {
      child.once('close', () => {
        this.#ready = false
        for (const finish of this.#requests.values())
          finish(true)
        if (!this.#closed)
          this.#onFailure?.()
        resolve()
      })
    })
    child.on('error', () => {
      for (const finish of this.#requests.values())
        finish(true)
    })
    child.on('message', (message: { id: string, value?: unknown, failed?: boolean }) => {
      this.#requests.get(message.id)?.(message.failed === true, message.value)
    })
    try {
      const { scope, epoch, policy } = this.#session
      const selection = { scope, epoch, ...policy, disclosure: (!!this.#installation.port || !!this.#installation.application) && policy.recall }
      const started = await this.#request('start', { release, profile, selection, application: this.#installation.application, port: this.#installation.port }, 20000)
      this.#signal.throwIfAborted()
      if (started !== true || !child.connected)
        throw new Error('Memory runtime unavailable')
      const common = { version: 'memory-management/1', scope, authorizationEpoch: 1, consentEpoch: 1 } as const
      const current = await this.management({ ...common, type: 'policy' })
      if (!current.policy || current.status !== 'ok')
        throw new Error('Memory policy unavailable')
      if (current.policy.recallEnabled !== policy.recall) {
        const reply = await this.management({
          ...common,
          type: 'set-recall',
          operation: randomUUID(),
          confirmed: true,
          expectedPolicy: current.policy.policyEpoch,
          enabled: policy.recall,
        })
        if (reply.status !== 'committed')
          throw new Error('Memory recall policy not committed')
      }
      this.#ready = true
    }
    catch (error) {
      await this.stop()
      throw error
    }
  }

  #request<T>(type: string, value: unknown, timeout = 5000, cancel?: AbortSignal): Promise<T> {
    const child = this.#child
    const signal = cancel ? AbortSignal.any([this.#signal, cancel]) : this.#signal
    if (!child?.connected || this.#closed || signal.aborted || this.#requests.size >= 16)
      return Promise.reject(new Error('Memory unavailable'))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#requests.get(id)?.(true)
        if (child.connected)
          child.send({ id, type: 'cancel' })
      }
      const timer = setTimeout(abort, timeout)
      const finish = (failed: boolean, result?: unknown) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.#requests.delete(id)
        if (failed)
          reject(new Error('Memory request unavailable'))
        else
          resolve(result as T)
      }
      signal.addEventListener('abort', abort, { once: true })
      this.#requests.set(id, finish)
      child.send({ id, type, value }, error => error && finish(true))
    })
  }

  health() {
    return { ready: this.#ready && !this.#closed && !!this.#child?.connected }
  }

  startBackground(onFailure: () => void) {
    this.#onFailure = onFailure
    void this.#request('background', undefined).catch(onFailure)
  }

  management(input: ManagementRequest, signal?: AbortSignal) {
    return this.#request<ManagementReply>('management', input, 5000, signal)
  }

  prepare(body: string, query: string, turn: string, reserve: number, signal: AbortSignal, route?: ProviderRoute) {
    return this.#request<string>('prepare', { body, query, turn, reserve, route }, 110, signal)
  }

  ingest(admission: FormationAdmission) {
    return this.#request<FormationReceipt>('ingest', admission)
  }

  async retire(messages: string[]) {
    const result = await this.#request<FormationReceipt>('reconcile', {
      type: 'delete-sources',
      operation: randomUUID(),
      version: 'airi-formation/1',
      scope: this.#session.scope,
      authorizationEpoch: 1,
      consentEpoch: 1,
      sources: messages.map(message => ({ message, revision: 1 })),
    })
    if (result.status !== 'forgotten')
      throw new Error('Source retirement unconfirmed')
  }

  async withdraw(operation: string) {
    const result = await this.#request<FormationReceipt>('reconcile', {
      type: 'withdraw',
      operation,
      version: 'airi-formation/1',
      scope: this.#session.scope,
      authorizationEpoch: 1,
      consentEpoch: 1,
    })
    if (result.status !== 'forgotten')
      throw new Error('Memory withdrawal unconfirmed')
  }

  async stop() {
    const child = this.#child
    this.#closed = true
    if (!child)
      return
    if (child.connected)
      child.send({ type: 'stop' })
    const timeout = setTimeout(() => child.kill(), 5000)
    try {
      await this.#exit
    }
    finally {
      clearTimeout(timeout)
    }
  }
}

export function memoryPartition(installation: Installation, scope: FormationScope, id: string, confirm: NativePartition['confirm']) {
  if (!/^[\w-]{1,96}$/u.test(id))
    throw new Error('Invalid local partition')
  const settings = memorySettings(join(installation.profile, 'local-memory', 'settings', id))
  let epoch = 0
  const open = (policy: LocalPolicy, signal: AbortSignal) => new MemoryProcess(installation, { policy, scope, epoch: ++epoch }, signal)
  const partition: NativePartition = {
    id,
    scope,
    open,
    confirm,
    save: (policy, pending) => settings.save(scope, policy, pending),
    async withdraw(operation) {
      const runtime = open({ enabled: true, formation: false, recall: false }, new AbortController().signal)
      try {
        await runtime.start()
        await runtime.withdraw(operation)
      }
      finally {
        await runtime.stop()
      }
    },
  }
  return { partition, settings }
}
