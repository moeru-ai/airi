import type { createContext, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'

import type { MemoryHost } from './memory-host'

import { defineInvokeHandler } from '@moeru/eventa'

import { memoryCommitted, memoryManagement, memoryPolicy, memoryRoute, memoryStatus } from '../../../shared/eventa/memory'

export function registerMemoryHostHandlers(
  context: ReturnType<typeof createContext>['context'],
  host: MemoryHost,
  verifySender: (options?: Partial<ElectronMainEmitOptions>) => void,
) {
  defineInvokeHandler(context, memoryRoute, (scope, options) => {
    verifySender(options)
    return host.route(scope)
  })
  defineInvokeHandler(context, memoryCommitted, (payload, options) => {
    verifySender(options)
    return host.committed(payload.generation, payload.user, payload.assistant)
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
