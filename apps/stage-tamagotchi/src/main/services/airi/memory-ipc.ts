import type { createContext, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'

import type { MemoryHost } from './memory-host'

import { randomUUID } from 'node:crypto'

import { defineInvokeHandler } from '@moeru/eventa'

import { memoryCommitted, memoryExchange, memoryInvalidate, memoryManagement, memoryPolicy, memoryRetire, memoryRoute, memoryStatus } from '../../../shared/eventa/memory'

export function registerMemoryHostHandlers(
  context: ReturnType<typeof createContext>['context'],
  host: MemoryHost,
  verifySender: (options?: Partial<ElectronMainEmitOptions>) => number,
) {
  let grant: { sender: number, generation: string, token: string, session: string, user: string, dispatched: boolean } | undefined
  defineInvokeHandler(context, memoryRoute, ({ scope, user }, options) => {
    const sender = verifySender(options)
    const generation = host.route(scope)
    if (!generation || typeof user !== 'string' || !/^[\w-]{1,96}$/u.test(user))
      return
    host.invalidate(scope.session)
    grant = { sender, generation, token: randomUUID(), session: scope.session, user, dispatched: false }
    return grant.token
  })
  defineInvokeHandler(context, memoryRetire, (payload, options) => {
    verifySender(options)
    return host.retire(payload.scope, payload.ids)
  })
  defineInvokeHandler(context, memoryInvalidate, (session, options) => {
    verifySender(options)
    if (grant?.session === session)
      grant = undefined
    host.invalidate(session)
  })
  defineInvokeHandler(context, memoryExchange, (payload, options) => {
    const sender = verifySender(options)
    const lease = grant
    const authorized = lease && lease.token === payload.generation && lease.user === payload.user && lease.sender === sender
    if (authorized)
      lease.dispatched = true
    return host.exchange({ ...payload, generation: authorized ? lease.generation : '' }, options?.abortController?.signal)
  })
  defineInvokeHandler(context, memoryCommitted, (payload, options) => {
    const sender = verifySender(options)
    if (!grant?.dispatched || grant.sender !== sender || grant.user !== payload.user || grant.token !== payload.generation)
      return false
    const { generation } = grant
    grant = undefined
    return host.committed(generation, payload.user, payload.assistant, payload.reply)
  })
  defineInvokeHandler(context, memoryStatus, (_, options) => {
    verifySender(options)
    return host.status()
  })
  defineInvokeHandler(context, memoryPolicy, (payload, options) => {
    verifySender(options)
    return host.update(payload.generation, payload.policy)
  })
  defineInvokeHandler(context, memoryManagement, (payload, options) => {
    verifySender(options)
    return host.manage(payload.generation, payload.action, options?.abortController?.signal)
  })
}
