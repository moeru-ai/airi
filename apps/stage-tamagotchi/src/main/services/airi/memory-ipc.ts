import type { createContext, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { WebContents } from 'electron'

import type { MemoryHost } from './memory-host'
import type { MemoryProfile } from './memory-profile'

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'

import { defineInvokeHandler } from '@moeru/eventa'

import { memoryCommitted, memoryDelivery, memoryExchange, memoryInvalidate, memoryManagement, memoryPolicy, memoryRead, memoryRelease, memoryRetire, memoryRoute, memoryStatus, memoryTool } from '../../../shared/eventa/memory'
import { ProviderCompletion, providerRoute } from './memory-provider'

export function registerMemoryHostHandlers(
  context: ReturnType<typeof createContext>['context'],
  host: MemoryHost,
  verifySender: (options?: Partial<ElectronMainEmitOptions>) => WebContents,
  profile?: Pick<MemoryProfile, 'select' | 'selectForStatus' | 'resetApproval' | 'matchesTurn' | 'approve' | 'approveTool' | 'retire'>,
) {
  async function verify(options?: Partial<ElectronMainEmitOptions>) {
    const sender = verifySender(options)
    await profile?.select(sender)
    return sender.id
  }
  // The owner has one selected partition. Hold its lease through persistence,
  // including local tools, but never queue ordinary requests or policy changes.
  let tail = Promise.resolve()
  const waiting = new Set<{ sender: number, session: string, cancel: () => void }>()
  let grant: {
    sender: number
    generation: string
    token: string
    session: string
    user: string
    revision: number
    dispatched: boolean
    shared?: boolean
    proof?: { text: string, reply: string }
    continuation?: { identity: string, text: string, calls: NonNullable<ProviderCompletion['pending']> }
    release: () => void
    refresh: () => void
    signal: AbortSignal
  } | undefined

  defineInvokeHandler(context, memoryRoute, async ({ scope, user }, options) => {
    const surface = verifySender(options)
    if (typeof user !== 'string' || !/^[\w-]{1,96}$/u.test(user))
      return
    // An absent grant permits account memory. A busy host cannot attest to that choice.
    if (waiting.size >= 16)
      throw new Error('Memory route unavailable')
    if (grant && (grant.generation !== host.status().generation || grant.revision !== host.revision))
      grant.release()
    if (options?.abortController?.signal.aborted)
      return
    const previous = tail
    const done = Promise.withResolvers<void>()
    const cancelled = new AbortController()
    const token = randomUUID()
    let timer: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      if (grant?.token === token)
        grant = undefined
      surface.removeListener('destroyed', release)
      surface.removeListener('render-process-gone', release)
      clearTimeout(timer)
      cancelled.abort()
      done.resolve()
    }
    const signal = options?.abortController?.signal
    surface.once('destroyed', release)
    surface.once('render-process-gone', release)
    signal?.addEventListener('abort', release, { once: true })
    timer = setTimeout(release, 60000)
    const request = { sender: surface.id, session: scope.session, cancel: release }
    waiting.add(request)
    tail = previous.then(() => done.promise).finally(() => waiting.delete(request))
    try {
      await Promise.race([previous, done.promise])
      signal?.throwIfAborted()
      cancelled.signal.throwIfAborted()
      await profile?.select(surface, scope?.session)
      const revision = host.revision
      const generation = await host.route(scope, signal)
      signal?.throwIfAborted()
      cancelled.signal.throwIfAborted()
      const status = host.status()
      if (revision !== host.revision || status.state === 'recovering' || status.state === 'starting' || (status.state === 'ready' && generation !== status.generation))
        throw new Error('Memory route unavailable')
      if (!generation)
        return
      host.invalidate(scope.session)
      waiting.delete(request)
      grant = { sender: surface.id, generation, token, session: scope.session, user, revision: host.revision, dispatched: false, release, refresh: () => timer?.refresh(), signal: cancelled.signal }
      return token
    }
    finally {
      signal?.removeEventListener('abort', release)
      if (grant?.token !== token)
        release()
    }
  })
  defineInvokeHandler(context, memoryRelease, (token, options) => {
    if (grant?.token === token && grant.sender === verifySender(options).id)
      grant.release()
  })
  defineInvokeHandler(context, memoryRetire, async (payload, options) => {
    if (profile)
      return profile.retire(verifySender(options), payload.scope, payload.ids, payload.whole)
    await verify(options)
    return host.retire(payload.scope, payload.ids)
  })
  defineInvokeHandler(context, memoryInvalidate, async ({ session, next }, options) => {
    const sender = verifySender(options)
    for (const request of waiting) {
      if (request.sender === sender.id && request.session === session)
        request.cancel()
    }
    if (grant && (grant.sender !== sender.id || grant.session !== session))
      return
    profile?.resetApproval()
    grant?.release()
    host.invalidate(session)
    if (next)
      await profile?.select(sender, next)
  })
  const streams = new Map<string, { sender: number, current: () => boolean, receipt: ProviderCompletion, finish: (receipt: ProviderCompletion, cancelled: boolean) => Promise<void>, reader: ReadableStreamDefaultReader<Uint8Array>, dispose: () => void, release: () => void }>()
  defineInvokeHandler(context, memoryRead, async ({ stream, cancel }, options) => {
    const entry = streams.get(stream)
    if (!entry || entry.sender !== verifySender(options).id)
      throw new Error('Unknown provider stream')
    if (!cancel) {
      grant?.refresh()
      const sender = verifySender(options)
      const chunk = await entry.reader.read().catch((error) => {
        entry.release()
        throw error
      })
      if (!entry.current() || !streams.has(stream)) {
        entry.release()
        throw new Error('Expired provider stream')
      }
      await profile?.select(sender).catch((error) => {
        entry.release()
        throw error
      })
      if (!entry.current() || !streams.has(stream)) {
        entry.release()
        throw new Error('Expired provider stream')
      }
      if (!chunk.done) {
        entry.receipt.append(chunk.value)
        return Buffer.from(chunk.value).toString('base64')
      }
    }
    // A streaming client can cancel as soon as it sees the final SSE event,
    // before the pending read observes EOF. A partial event proves nothing.
    streams.delete(stream)
    entry.dispose()
    await entry.finish(entry.receipt, !!cancel)
    await entry.reader.cancel().catch(() => {})
  })
  defineInvokeHandler(context, memoryDelivery, async (input, options) => {
    const sender = verifySender(options)
    const lease = grant
    const continuation = lease?.continuation
    const target = providerRoute(input, continuation?.calls)
    const current = () => {
      const status = host.status()
      return lease === grant && lease?.generation === status.generation && status.state === 'ready' && status.formation && lease.revision === host.revision
    }
    if (!profile || !target || !lease || (lease.dispatched && !continuation) || !current() || lease.sender !== sender.id || input.generation !== lease.token || input.user !== lease.user || streams.size >= 4)
      return
    const { route, reserve, headers } = target
    if (continuation && (target.identity !== continuation.identity || input.text !== continuation.text))
      return
    lease.dispatched = true
    lease.continuation = undefined
    const recall = !continuation && host.status().recall && target.disclose
      && await profile.approve(lease.generation, route.endpoint, route.model, target.identity)
    const deadline = performance.now() + 150
    if (!current()) {
      lease.release()
      return
    }
    const prepared = recall ? await host.prepare(lease.generation, route, target.candidate, input.text, input.user, reserve) : undefined
    if (!await profile.matchesTurn(sender, input.user, input.text) || !current() || options?.abortController?.signal.aborted) {
      lease.release()
      return
    }
    const baseline = Buffer.byteLength(target.candidate)
    const room = 131072 - reserve - baseline
    const delta = prepared ? Buffer.byteLength(prepared.body) - baseline : 0
    const useRecall = prepared && performance.now() < deadline && delta > 0 && delta <= Math.min(2048, Math.floor(room / 5))
    lease.shared ||= !!useRecall
    lease.refresh()
    const response = await fetch(route.endpoint, {
      method: 'POST',
      body: useRecall ? prepared.body : input.body,
      headers,
      redirect: 'error',
      signal: options?.abortController ? AbortSignal.any([lease.signal, options.abortController.signal]) : lease.signal,
    }).catch((error) => {
      lease.release()
      throw error
    })
    const reader = response.body?.getReader()
    if (!reader) {
      lease.release()
      throw new Error('Missing provider stream')
    }
    const stream = randomUUID()
    const abort = () => {
      if (streams.delete(stream))
        void reader.cancel().catch(() => {})
    }
    lease.signal.throwIfAborted()
    lease.signal.addEventListener('abort', abort, { once: true })
    streams.set(stream, {
      sender: sender.id,
      current,
      reader,
      dispose: () => lease.signal.removeEventListener('abort', abort),
      release: lease.release,
      receipt: new ProviderCompletion(),
      async finish(receipt, cancelled) {
        const reply = await receipt.finish(route.protocol, cancelled)
        if (!response.ok || !current())
          return lease.release()
        if (reply)
          lease.proof = { text: input.text, reply }
        else if (receipt.pending)
          lease.continuation = { identity: target.identity, text: input.text, calls: receipt.pending }
        else
          lease.release()
      },
    })
    return {
      stream,
      shared: !!useRecall,
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'text/event-stream',
      retryAfter: response.headers.get('retry-after') ?? undefined,
    }
  })
  defineInvokeHandler(context, memoryTool, async ({ generation, action }, options) => {
    const lease = grant
    if (!profile || !lease?.shared || lease.token !== generation || typeof action !== 'string' || action.length > 2048)
      return false
    const current = async () => await verify(options) === lease.sender && grant === lease
      && lease.generation === host.status().generation && lease.revision === host.revision
    return await current() && await profile.approveTool(action) && await current()
  })
  defineInvokeHandler(context, memoryExchange, async (payload, options) => {
    const sender = verifySender(options).id
    const lease = grant
    const authorized = lease && lease.token === payload.generation && lease.user === payload.user && lease.sender === sender
    if (authorized && !profile)
      lease.dispatched = true
    return host.exchange({ ...payload, generation: authorized ? lease.generation : '' }, options?.abortController?.signal)
  })
  defineInvokeHandler(context, memoryCommitted, async (payload, options) => {
    const lease = grant
    if (!lease?.dispatched || lease.sender !== verifySender(options).id || lease.user !== payload.user || lease.token !== payload.generation)
      return false
    if (profile && (!lease.proof || lease.revision !== host.revision || !host.status().formation))
      return false
    lease.dispatched = false
    try {
      await verify(options)
      if (grant !== lease || lease.revision !== host.revision || lease.generation !== host.status().generation)
        return false
      return await host.committed(lease.generation, payload.user, payload.assistant, payload.reply, lease.proof)
    }
    finally {
      lease.release()
    }
  })
  defineInvokeHandler(context, memoryStatus, async (session, options) => {
    const sender = verifySender(options)
    if (!grant || grant.sender === sender.id)
      await profile?.selectForStatus(sender, session)
    return host.status()
  })
  defineInvokeHandler(context, memoryPolicy, async (payload, options) => {
    await verify(options)
    profile?.resetApproval()
    const updated = await host.update(payload.generation, payload.policy)
    if (grant && (grant.generation !== updated.generation || !updated.formation))
      grant.release()
    return updated
  })
  defineInvokeHandler(context, memoryManagement, async (payload, options) => {
    await verify(options)
    return host.manage(payload.generation, payload.action, options?.abortController?.signal)
  })
}
