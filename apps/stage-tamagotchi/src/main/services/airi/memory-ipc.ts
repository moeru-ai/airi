import type { createContext, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { WebContents } from 'electron'

import type { MemoryHost } from './memory-host'
import type { MemoryProfile } from './memory-profile'

import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'

import { defineInvokeHandler } from '@moeru/eventa'

import { memoryCommitted, memoryDelivery, memoryExchange, memoryInvalidate, memoryManagement, memoryPolicy, memoryRead, memoryRetire, memoryRoute, memoryStatus } from '../../../shared/eventa/memory'
import { ProviderCompletion, providerRoute } from './memory-provider'

export function registerMemoryHostHandlers(
  context: ReturnType<typeof createContext>['context'],
  host: MemoryHost,
  verifySender: (options?: Partial<ElectronMainEmitOptions>) => WebContents,
  profile?: MemoryProfile,
) {
  async function verify(options?: Partial<ElectronMainEmitOptions>) {
    const sender = verifySender(options)
    await profile?.select(sender)
    return sender.id
  }
  let grant: { sender: number, generation: string, token: string, session: string, user: string, revision: number, dispatched: boolean, proof?: { text: string, reply: string } } | undefined
  defineInvokeHandler(context, memoryRoute, async ({ scope, user }, options) => {
    const surface = verifySender(options)
    await profile?.select(surface, scope?.session)
    const sender = surface.id
    const generation = host.route(scope)
    if (!generation || typeof user !== 'string' || !/^[\w-]{1,96}$/u.test(user))
      return
    host.invalidate(scope.session)
    grant = { sender, generation, token: randomUUID(), session: scope.session, user, revision: host.revision, dispatched: false }
    return grant.token
  })
  defineInvokeHandler(context, memoryRetire, async (payload, options) => {
    if (profile)
      return profile.retire(verifySender(options), payload.scope, payload.ids, payload.whole)
    await verify(options)
    return host.retire(payload.scope, payload.ids)
  })
  defineInvokeHandler(context, memoryInvalidate, async ({ session, next }, options) => {
    const sender = verifySender(options)
    if (grant?.session === session)
      grant = undefined
    host.invalidate(session)
    if (next)
      await profile?.select(sender, next)
  })
  const streams = new Map<string, { sender: number, current: () => boolean, receipt: ProviderCompletion, finish: (receipt: ProviderCompletion, cancelled: boolean) => void, reader: ReadableStreamDefaultReader<Uint8Array>, timer: ReturnType<typeof setTimeout> }>()
  defineInvokeHandler(context, memoryRead, async ({ stream, cancel }, options) => {
    const entry = streams.get(stream)
    if (!entry || entry.sender !== verifySender(options).id)
      throw new Error('Unknown provider stream')
    if (!cancel) {
      entry.timer.refresh()
      const sender = verifySender(options)
      const chunk = await entry.reader.read()
      await profile?.select(sender)
      if (!entry.current() || !streams.has(stream)) {
        streams.delete(stream)
        clearTimeout(entry.timer)
        await entry.reader.cancel()
        throw new Error('Expired provider stream')
      }
      if (!chunk.done) {
        entry.receipt.append(chunk.value)
        return Buffer.from(chunk.value).toString('base64')
      }
    }
    // A streaming client can cancel as soon as it sees the final SSE event,
    // before the pending read observes EOF. A partial event proves nothing.
    entry.finish(entry.receipt, !!cancel)
    streams.delete(stream)
    clearTimeout(entry.timer)
    await entry.reader.cancel()
  })
  defineInvokeHandler(context, memoryDelivery, async (input, options) => {
    const sender = verifySender(options)
    const lease = grant
    const target = providerRoute(input)
    const current = () => {
      const status = host.status()
      return lease === grant && lease?.generation === status.generation && status.state === 'ready' && status.formation && lease.revision === host.revision
    }
    if (!profile || !target || !lease || lease.dispatched || !current() || lease.sender !== sender.id || input.generation !== lease.token || input.user !== lease.user || streams.size >= 4)
      return
    const { route, reserve } = target
    lease.dispatched = true
    const recall = host.status().recall && target.disclose
    if (recall && !await profile.approve(lease.generation, route.endpoint, route.model))
      return
    const deadline = performance.now() + 150
    if (!current())
      return
    const prepared = recall ? await host.prepare(lease.generation, route, target.candidate, input.text, input.user, reserve) : undefined
    await profile.select(sender)
    if (!current() || options?.abortController?.signal.aborted)
      return
    const headers = new Headers()
    for (const [name, value] of Object.entries(input.headers)) {
      if (!['authorization', 'content-type', 'accept', 'openai-organization', 'openai-project'].includes(name))
        return
      headers.set(name, value)
    }
    const baseline = Buffer.byteLength(target.candidate)
    const room = 131072 - reserve - baseline
    const delta = prepared ? Buffer.byteLength(prepared.body) - baseline : 0
    const useRecall = prepared && performance.now() < deadline && delta > 0 && delta <= Math.min(2048, Math.floor(room / 5))
    const response = await fetch(route.endpoint, {
      method: 'POST',
      body: useRecall ? prepared.body : input.body,
      headers,
      redirect: 'error',
      signal: options?.abortController?.signal,
    })
    const reader = response.body?.getReader()
    if (!reader)
      throw new Error('Missing provider stream')
    const stream = randomUUID()
    const timer = setTimeout(() => {
      streams.delete(stream)
      void reader.cancel().catch(() => {})
    }, 60000)
    streams.set(stream, {
      sender: sender.id,
      current,
      reader,
      timer,
      receipt: new ProviderCompletion(),
      finish(receipt, cancelled) {
        const reply = receipt.finish(route.protocol, cancelled)
        if (response.ok && reply && current())
          lease.proof = { text: input.text, reply }
      },
    })
    return { stream, status: response.status, contentType: response.headers.get('content-type') ?? 'text/event-stream' }
  })
  defineInvokeHandler(context, memoryExchange, async (payload, options) => {
    const sender = await verify(options)
    const lease = grant
    const authorized = lease && lease.token === payload.generation && lease.user === payload.user && lease.sender === sender
    if (authorized)
      lease.dispatched = true
    return host.exchange({ ...payload, generation: authorized ? lease.generation : '' }, options?.abortController?.signal)
  })
  defineInvokeHandler(context, memoryCommitted, async (payload, options) => {
    const sender = await verify(options)
    if (!grant?.dispatched || grant.sender !== sender || grant.user !== payload.user || grant.token !== payload.generation)
      return false
    if (profile && (!grant.proof || grant.revision !== host.revision))
      return false
    const { generation, proof } = grant
    grant = undefined
    return host.committed(generation, payload.user, payload.assistant, payload.reply, proof)
  })
  defineInvokeHandler(context, memoryStatus, async (_, options) => {
    await verify(options)
    return host.status()
  })
  defineInvokeHandler(context, memoryPolicy, async (payload, options) => {
    await verify(options)
    return host.update(payload.generation, payload.policy)
  })
  defineInvokeHandler(context, memoryManagement, async (payload, options) => {
    await verify(options)
    return host.manage(payload.generation, payload.action, options?.abortController?.signal)
  })
}
