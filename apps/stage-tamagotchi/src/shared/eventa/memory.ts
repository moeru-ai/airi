import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { ManagementAction, ManagementReply } from '@proj-airi/stage-shared/memory-management'
import type { LocalPolicy, LocalStatus, MemoryProviderSelection } from '@proj-airi/stage-shared/memory-policy'

import { defineInvokeEventa } from '@moeru/eventa'

export const memoryRoute = defineInvokeEventa<string | undefined, { scope: FormationScope, user: string }>('eventa:invoke:memory:route')
export const memoryRetire = defineInvokeEventa<void, { scope: FormationScope, ids: string[], whole?: boolean }>('eventa:invoke:memory:retire')
export const memoryRelease = defineInvokeEventa<void, string>('eventa:invoke:memory:release')
export const memoryInvalidate = defineInvokeEventa<void, { session: string, next?: string }>('eventa:invoke:memory:invalidate')
export const memoryExchange = defineInvokeEventa<string, { generation: string, user: string, body: string, text: string }>('eventa:invoke:memory:exchange')
export const memoryCommitted = defineInvokeEventa<boolean, { generation: string, user: string, assistant: string, reply?: string }>('eventa:invoke:memory:committed')
export const memoryStatus = defineInvokeEventa<LocalStatus, string | undefined>('eventa:invoke:memory:status')
export const memoryPolicy = defineInvokeEventa<LocalStatus, { generation: string, policy: LocalPolicy }>('eventa:invoke:memory:policy')
export const memoryManagement = defineInvokeEventa<ManagementReply, { generation: string, action: ManagementAction }>('eventa:invoke:memory:management')

export interface MemoryDelivery {
  selection: MemoryProviderSelection
  generation: string
  user: string
  text: string
  endpoint: string
  body: string
  headers: Record<string, string>
}

export const memoryTool = defineInvokeEventa<boolean, { generation: string, action: string }>('eventa:invoke:memory:tool')
export const memoryDelivery = defineInvokeEventa<{ stream: string, status: number, contentType: string, shared: boolean, retryAfter?: string } | undefined, MemoryDelivery>('eventa:invoke:memory:delivery')
export const memoryRead = defineInvokeEventa<string | undefined, { stream: string, cancel?: boolean }>('eventa:invoke:memory:read')
