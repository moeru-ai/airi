import type { FormationAdmission, FormationReceipt, FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { ManagementAction, ManagementReply, ManagementRequest } from '@proj-airi/stage-shared/memory-management'
import type { LocalPolicy, LocalStatus } from '@proj-airi/stage-shared/memory-policy'

import type { ChatAttempt, ConversationJournal } from './memory-conversation'

import process from 'node:process'

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { managementRequestSchema, managementVersion } from '@proj-airi/stage-shared/memory-management'
import { policySchema } from '@proj-airi/stage-shared/memory-policy'
import { safeParse } from 'valibot'

interface Owner {
  start: () => Promise<void>
  stop: () => Promise<void>
  retire?: (messages: string[]) => Promise<void>
  prepare?: (body: string, query: string, turn: string, reserve: number, signal: AbortSignal) => Promise<string>
  ingest?: (admission: FormationAdmission) => Promise<FormationReceipt>
  startBackground?: (onFailure: () => void) => void
  health?: () => { ready: boolean } | undefined
  management: (request: ManagementRequest, signal?: AbortSignal) => Promise<ManagementReply>
}

export interface NativePartition {
  id: string
  scope: FormationScope
  conversation?: { journal: ConversationJournal, send: (body: string, signal?: AbortSignal) => string | Promise<string> }
  committed?: (user: string, assistant: string) => Promise<FormationAdmission | undefined>
  confirm: (action: LocalPolicy | ManagementAction) => Promise<boolean>
  save: (policy: LocalPolicy, withdrawalPending?: string) => Promise<void>
  withdraw: (operation: string) => Promise<void>
  open: (policy: LocalPolicy, signal: AbortSignal) => Owner
}

const disabled = { enabled: false, formation: false, recall: false }

/** Only the main process binds a verified profile and supplies the runtime factory. */
export class MemoryHost {
  #partition?: NativePartition
  #owner?: Owner
  #generation = new AbortController()
  #queue = Promise.resolve()
  #closed = false
  #retiring = 0
  #pending = new Map<string, string>()
  #status: LocalStatus = { ...disabled, generation: randomUUID(), state: process.platform === 'win32' && process.arch === 'x64' ? 'unavailable' : 'unsupported' }

  status() {
    if (this.#status.state === 'ready' && this.#owner?.health && !this.#owner.health()?.ready)
      this.#failed()
    return { ...this.#status }
  }

  route(scope: FormationScope) {
    const selected = this.#partition?.scope
    if (selected && scope?.user === selected.user && scope.character === selected.character && scope.session === selected.session
      && this.#status.state !== 'disabled') {
      return this.#status.generation
    }
  }

  invalidate(session: string) {
    if (session === this.#partition?.scope.session)
      this.#partition?.conversation?.journal.invalidate()
  }

  async retire(scope: FormationScope, ids: string[]) {
    const partition = this.#partition
    const journal = partition?.conversation?.journal
    const owner = this.#owner
    if (!journal || !owner?.retire || !this.route(scope) || !Array.isArray(ids) || !ids.length || ids.length > 64
      || ids.some(id => typeof id !== 'string' || !/^[\w-]{1,96}$/u.test(id))) {
      return
    }
    journal.invalidate()
    this.#retiring++
    try {
      const messages = await journal.sources(ids)
      if (messages.length && owner === this.#owner)
        await owner.retire(messages)
    }
    catch {
      if (owner === this.#owner)
        this.#failed()
    }
    finally {
      this.#retiring--
    }
  }

  async exchange(input: ChatAttempt, cancellation?: AbortSignal) {
    const partition = this.#partition
    const conversation = partition?.conversation
    if (!conversation)
      throw new Error('No authorized provider')
    const { generation, user, body } = input
    const owner = this.#owner
    cancellation?.throwIfAborted()
    if (this.#retiring || generation !== this.#status.generation || !owner || !this.#status.formation || this.#status.state !== 'ready')
      return conversation.send(body, cancellation)
    const signal = cancellation ? AbortSignal.any([this.#generation.signal, cancellation]) : this.#generation.signal
    return conversation.journal.exchange(input, signal, async (query, reserve) => {
      if (!owner.prepare || !this.#status.recall)
        return body
      return owner.prepare(body, query, user, reserve, signal)
    }, (serialized) => {
      signal.throwIfAborted()
      if (this.#owner !== owner || this.#status.generation !== generation || this.#partition !== partition)
        throw new Error('Conversation expired')
      return conversation.send(serialized, signal)
    })
  }

  async committed(generation: string, user: string, assistant: string, reply = '') {
    const partition = this.#partition
    const owner = this.#owner
    if (typeof user !== 'string' || typeof assistant !== 'string' || !/^[\w-]{1,96}$/u.test(user) || !/^[\w-]{1,96}$/u.test(assistant))
      return false
    if ((!partition?.committed && !partition?.conversation) || !owner?.ingest || !this.#status.formation || generation !== this.#status.generation)
      return false
    const admission = partition.conversation
      ? await partition.conversation.journal.commit(user, assistant, reply)
      : await partition.committed?.(user, assistant)
    if (!admission || this.route(admission.event.scope) !== generation || owner !== this.#owner
      || admission.event.turn !== user || admission.event.userMessage.id !== user || admission.event.assistantMessage.id !== assistant) {
      return false
    }
    const result = await owner.ingest(admission)
    return result.status === 'queued' || result.status === 'committed'
  }

  #failed() {
    if (this.#generation.signal.aborted)
      return
    this.#partition?.conversation?.journal.invalidate()
    this.#generation.abort()
    this.#queue = this.#queue.then(async () => {
      await this.#owner?.stop()
      this.#owner = undefined
    }).catch(() => {})
    this.#status = { ...disabled, generation: randomUUID(), state: 'recovering' }
  }

  bind(partition?: NativePartition, withdrawalPending?: string) {
    if (this.#closed || this.#status.state === 'unsupported')
      return this.#queue
    if (partition && withdrawalPending)
      this.#pending.set(partition.id, withdrawalPending)
    this.#partition = partition
    return this.#replace(disabled, false)
  }

  async update(generation: string, input: LocalPolicy) {
    const partition = this.#partition
    const parsed = safeParse(policySchema, input)
    if (!partition || !parsed.success || !['ready', 'disabled'].includes(this.#status.state) || generation !== this.#status.generation || this.#closed)
      return this.status()
    const policy = parsed.output.enabled ? parsed.output : disabled
    if (!policy.enabled && !this.#status.enabled)
      return this.status()
    if (!await partition.confirm({ ...policy }))
      return this.status()
    if (generation === this.#status.generation)
      await this.#replace(policy, true)
    return this.status()
  }

  #replace(policy: LocalPolicy, persist: boolean) {
    this.#partition?.conversation?.journal.invalidate()
    this.#generation.abort()
    this.#generation = new AbortController()
    const signal = this.#generation.signal
    const partition = this.#partition
    if (partition && persist && !policy.enabled)
      this.#pending.set(partition.id, randomUUID())
    this.#status = { ...disabled, state: 'starting', generation: randomUUID(), partition: partition?.id }
    this.#queue = this.#queue.then(async () => {
      await this.#owner?.stop()
      this.#owner = undefined
      const operation = partition && this.#pending.get(partition.id)
      if (partition && operation) {
        await partition.save(disabled, operation)
        await partition.withdraw(operation)
        await partition.save(disabled)
        this.#pending.delete(partition.id)
      }
      if (signal.aborted)
        return
      if (partition && persist && policy.enabled)
        await partition.save(policy)
      if (signal.aborted)
        return
      if (!partition || !policy.enabled) {
        this.#status.state = partition ? 'disabled' : 'unavailable'
        return
      }
      this.#owner = partition.open(policy, signal)
      await this.#owner.start()
      if (!signal.aborted) {
        this.#status = { ...this.#status, ...policy, state: 'ready' }
        if (policy.formation) {
          this.#owner.startBackground?.(() => {
            if (!signal.aborted)
              this.#failed()
          })
        }
      }
    }).catch(async () => {
      if (!signal.aborted)
        this.#status.state = 'recovering'
      try {
        await this.#owner?.stop()
        this.#owner = undefined
      }
      catch {
        // Keep ownership until the next stop succeeds.
      }
    })
    return this.#queue
  }

  async manage(generation: string, action: ManagementAction, cancellation?: AbortSignal): Promise<ManagementReply> {
    const partition = this.#partition
    const owner = this.#owner
    if (!owner || !partition || this.#status.state !== 'ready' || generation !== this.#status.generation)
      return { status: 'unavailable' }
    const signal = cancellation ? AbortSignal.any([cancellation, this.#generation.signal]) : this.#generation.signal
    if (!action || typeof action !== 'object' || 'scope' in action || 'confirmed' in action || !['list', 'search', 'history', 'detail', 'pending', 'policy', 'status', 'correct', 'forget'].includes(action.type))
      return { status: 'rejected' }
    const mutation = action.type === 'correct' || action.type === 'forget'
    const parsed = safeParse(managementRequestSchema, {
      ...action,
      version: managementVersion,
      scope: partition.scope,
      authorizationEpoch: 1,
      consentEpoch: 1,
      ...(mutation ? { confirmed: true } : {}),
    })
    if (!parsed.success || signal.aborted)
      return { status: 'rejected' }
    if (mutation && !await partition.confirm(action))
      return { status: 'rejected' }
    if (signal.aborted)
      return { status: 'cancelled' }
    if (mutation)
      partition.conversation?.journal.invalidate()
    let result = await owner.management(parsed.output, signal)
    // A background step can occupy the worker briefly. Never replay a confirmed mutation.
    for (const wait of [25, 75, 150]) {
      if (mutation || result.status !== 'overload')
        break
      await delay(wait, undefined, { signal }).catch(() => {})
      if (signal.aborted || this.#owner !== owner)
        return { status: 'cancelled' }
      result = await owner.management(parsed.output, signal)
    }
    if (mutation)
      partition.conversation?.journal.invalidate()
    return signal.aborted ? { status: 'cancelled' } : result
  }

  async stop() {
    this.#closed = true
    this.#partition = undefined
    await this.#replace(disabled, false)
    if (this.#owner)
      throw new Error('Memory owner did not stop')
  }
}
