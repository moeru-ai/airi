import type { FormationAdmission, FormationReceipt, FormationScope } from './formation-contract'
import type { FormationReconcile } from './formation-reconcile'
import type { Delivery, HostAuthority, Installation, Selection } from './host-contract'
import type { ManagementRequest, ManagementResult } from './management-contract'

import process from 'node:process'

import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { is } from 'valibot'

import { MemoryOwner } from './client'
import { envelopeHash } from './egress'
import { formationAdmissionSchema, formationScope, formationVersion } from './formation-contract'
import { monotonicNow } from './protocol'

export type { FormationAdmission, FormationReceipt, FormationScope } from './formation-contract'
export type { FormationReconcile } from './formation-reconcile'
export type { Delivery, HostAuthority, Installation, Selection } from './host-contract'
export type { ManagementRequest, ManagementResult } from './management-contract'

export function available() {
  return process.platform === 'win32' && process.arch === 'x64' && process.versions.node === '26.12.1'
}

function allowed(delivery: Delivery, base?: number, total?: number) {
  const { window, outputReserve } = delivery
  if (![window, outputReserve, base, total].every(Number.isSafeInteger)
    || base === undefined || total === undefined || base < 1 || total <= base || outputReserve < 1 || window <= outputReserve) {
    return false
  }
  const remaining = window - outputReserve - base
  return total - base <= Math.min(2048, Math.floor(remaining / 5))
}

/** One trusted host instance owns one immutable selection until stop completes. */
export class LocalMemory {
  readonly #installation: Installation
  readonly #host: HostAuthority
  #owner?: MemoryOwner
  #selection?: Selection
  #epochs?: { authorizationEpoch: number, consentEpoch: number }
  #closed = false
  #lastAttempt?: string
  #attempts = new Set<string>()
  #read?: Promise<ManagementResult>
  #waiting = false
  #priority = 0

  constructor(installation: Installation, authority: HostAuthority) {
    this.#installation = structuredClone(installation)
    this.#host = authority
  }

  async start() {
    const selected = structuredClone(this.#host.selection())
    const { catalogRoot, assets, mode, nodeExecutable } = this.#installation
    if (this.#owner || this.#closed || selected.enabled !== true || !is(formationScope, selected.scope)
      || !Number.isSafeInteger(selected.epoch) || selected.epoch < 1) {
      throw new Error('memory-disabled')
    }
    if (!available() || !['application', 'development'].includes(mode)
      || ![catalogRoot, nodeExecutable, assets.runtime, assets.model, assets.tokenizer].every(path => isAbsolute(path))) {
      throw new Error('memory-unavailable')
    }
    const { user, character, session } = selected.scope
    const slot = envelopeHash(JSON.stringify([user, character, session]))
    const owner = this.#owner = new MemoryOwner(`${mode}-${slot}`, {
      catalogRoot,
      assets,
      nodeExecutable,
      keyMode: mode === 'application' ? 'windows-current-user' : 'development',
      profile: {},
    })
    this.#selection = selected
    try {
      await owner.start()
      const prior = await owner.formationEpochs(selected.scope)
      const epochs = {
        authorizationEpoch: Math.max(1, prior.authorizationEpoch),
        consentEpoch: prior.enabled ? prior.consentEpoch : prior.consentEpoch + 1,
      }
      if (prior.paused && prior.authorizationEpoch)
        epochs.authorizationEpoch++
      this.#assert(selected.scope)
      const result = await owner.formationControl({ version: formationVersion, type: 'select', scope: selected.scope, ...epochs, enabled: true })
      if (result.status !== 'committed')
        throw new Error(result.reason)
      this.#assert(selected.scope)
      if (!selected.formation) {
        epochs.authorizationEpoch++
        const pause = await owner.formationPause({ version: formationVersion, scope: selected.scope, ...epochs })
        if (pause.status !== 'committed')
          throw new Error(pause.reason)
      }
      this.#assert(selected.scope)
      this.#epochs = epochs
    }
    catch (error) {
      await this.stop()
      throw error
    }
  }

  #assert(scope: FormationScope) {
    if (this.#closed || !this.#selection || !this.#owner || !isDeepStrictEqual(scope, this.#selection.scope)
      || !isDeepStrictEqual(this.#selection, this.#host.selection())) {
      throw new Error('memory-selection-changed')
    }
    return this.#owner
  }

  #active(scope: FormationScope) {
    const owner = this.#assert(scope)
    if (!this.#epochs || !owner.health().ready)
      throw new Error('memory-unavailable')
    return owner
  }

  health() {
    return this.#owner?.health()
  }

  async ingest(input: FormationAdmission): Promise<FormationReceipt> {
    const owner = this.#active(input.event.scope)
    if (this.#selection?.formation !== true)
      return { status: 'rejected', reason: 'formation-paused' }
    if (!is(formationAdmissionSchema, input))
      return { status: 'rejected', reason: 'invalid-source' }
    const committed = this.#host.committed(structuredClone(input.event.scope), input.event.turn)
    if (!committed || !isDeepStrictEqual(input, committed))
      return { status: 'rejected', reason: 'unverified-source' }
    this.#assert(committed.event.scope)
    return owner.formationAdmit({ content: committed.content, event: { ...committed.event, ...this.#epochs } })
  }

  formationStep() {
    if (this.#selection?.formation !== true)
      throw new Error('formation-paused')
    return this.#active(this.#selection.scope).formationStep()
  }

  historyIndexStep() {
    const scope = this.#host.selection().scope
    return this.#active(scope).historyIndexStep({ user: scope.user, character: scope.character })
  }

  async reconcile(input: FormationReconcile) {
    const owner = this.#active(input.scope)
    if (this.#host.confirm(structuredClone(input)) !== true)
      return { status: 'rejected' as const, reason: 'confirmation-required' }
    this.#assert(input.scope)
    this.#priority++
    const epochs = this.#epochs!
    const result = await owner.formationReconcile({
      ...input,
      authorizationEpoch: epochs.authorizationEpoch + Number(input.type === 'pause' || input.type === 'withdraw'),
      consentEpoch: epochs.consentEpoch + Number(input.type === 'withdraw'),
    })
    if (input.type === 'withdraw' || input.type === 'pause' || input.type === 'delete-session')
      await this.stop()
    return result
  }

  async management(input: ManagementRequest, signal?: AbortSignal): Promise<ManagementResult> {
    const owner = this.#active(input.scope)
    if (['correct', 'forget', 'set-recall', 'export', 'restore'].includes(input.type)) {
      if (this.#host.confirm(structuredClone(input)) !== true)
        return { status: 'rejected', reason: 'confirmation-required' }
      this.#assert(input.scope)
    }
    const bound = structuredClone({ ...input, ...this.#epochs })
    if (['correct', 'forget', 'set-recall'].includes(input.type)) {
      this.#priority++
      const result = await owner.management(bound, signal)
      this.#assert(input.scope)
      return result
    }
    // One waiting read fits behind an active page. Recall and mutations invalidate its reservation.
    if (this.#read) {
      if (this.#waiting)
        return { status: 'overload' }
      const priority = this.#priority
      this.#waiting = true
      try {
        await this.#read
      }
      finally {
        this.#waiting = false
      }
      if (priority !== this.#priority || signal?.aborted)
        return { status: 'cancelled' }
      this.#assert(bound.scope)
    }
    const read = this.#read = owner.management(bound, signal)
    try {
      const result = await read
      this.#assert(bound.scope)
      return result
    }
    finally {
      if (this.#read === read)
        this.#read = undefined
    }
  }

  async deliver(signal?: AbortSignal) {
    const started = monotonicNow()
    const selected = this.#selection
    if (selected?.recall !== true || selected.disclosure !== true || signal?.aborted)
      return 'restricted'
    const owner = this.#active(selected.scope)
    const snapshot = structuredClone(this.#host.delivery())
    if (!snapshot || !Number.isFinite(snapshot.deadline))
      return 'route-invalidation'
    const { route, body, turn, request, attempt, query, mode, context, observedAt } = snapshot
    const deadline = Math.min(started + 150, snapshot.deadline)
    const { user, character, session } = selected.scope
    const identity = JSON.stringify([request, attempt])
    if (this.#attempts.has(identity) || this.#host.permits(structuredClone(route)) !== true || deadline <= monotonicNow())
      return 'restricted'
    if (this.#attempts.size >= 256)
      this.#attempts.delete(this.#attempts.values().next().value!)
    this.#attempts.add(identity)
    this.#lastAttempt = identity
    this.#priority++
    const result = await owner.recall({
      scope: { user, character },
      session,
      global: false,
      turn,
      request,
      attempt,
      route,
      deadline,
    }, {
      query,
      v5: {
        queryId: turn,
        context,
        observedAt,
        now: Math.floor(started),
        captureBody: body,
        m3: { version: 'm3/1', mode },
        roles: { speaker: user, addressee: character },
      },
    }, signal)
    if (result.status !== 'attachable')
      return result.status
    const { authority, capture, evidence } = result
    const current = () => !signal?.aborted && !this.#closed && this.#lastAttempt === identity
      && this.#host.permits(structuredClone(route)) === true
      && isDeepStrictEqual(snapshot, this.#host.delivery()) && isDeepStrictEqual(selected, this.#host.selection())
      && !owner.authorize(authority) && monotonicNow() < deadline
    if (!capture || !evidence.length || authority.request !== request || authority.attempt !== attempt
      || authority.turn !== turn || authority.session !== session || authority.deadline !== deadline
      || authority.scope.user !== user || authority.scope.character !== character || authority.global
      || !isDeepStrictEqual(authority.route, route) || capture.tokenizer !== route.tokenizer
      || capture.baseDigest !== envelopeHash(body) || capture.bodyDigest !== envelopeHash(capture.body) || !current()) {
      return 'restricted'
    }
    const base = this.#host.count(structuredClone(route), body, deadline)
    if (!current())
      return 'restricted'
    const total = this.#host.count(structuredClone(route), capture.body, deadline)
    if (!allowed(snapshot, base, total) || !current())
      return 'restricted'
    this.#host.dispatch(route, capture.body)
    return 'attached'
  }

  async stop() {
    this.#closed = true
    await this.#owner?.stop()
  }
}
