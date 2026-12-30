import type { InjectionKey, Ref } from 'vue'

import type { ManagementAction, ManagementReply } from './memory-management'

import * as v from 'valibot'

export const policySchema = v.strictObject({
  enabled: v.boolean(),
  formation: v.boolean(),
  recall: v.boolean(),
})

export type LocalPolicy = v.InferOutput<typeof policySchema>

export interface MemoryProviderSelection {
  provider: string
  base: string
  model: string
  protocol: 'chat' | 'responses' | 'gemini'
}

export interface LocalStatus extends LocalPolicy {
  state: 'unsupported' | 'unavailable' | 'disabled' | 'starting' | 'ready' | 'recovering'
  generation: string
  partition?: string
}

export interface LocalClient {
  status: Readonly<Ref<LocalStatus>>
  update: (policy: LocalPolicy) => Promise<void>
  request: (action: ManagementAction, signal?: AbortSignal) => Promise<ManagementReply>
}

export const localClientKey: InjectionKey<() => LocalClient> = Symbol('local-memory')
