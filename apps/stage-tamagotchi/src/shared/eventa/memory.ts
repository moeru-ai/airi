import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { ManagementAction, ManagementReply } from '@proj-airi/stage-shared/memory-management'
import type { LocalPolicy, LocalStatus } from '@proj-airi/stage-shared/memory-policy'

import { defineInvokeEventa } from '@moeru/eventa'

export const memoryRoute = defineInvokeEventa<string | undefined, FormationScope>('eventa:invoke:memory:route')
export const memoryCommitted = defineInvokeEventa<boolean, { generation: string, user: string, assistant: string }>('eventa:invoke:memory:committed')
export const memoryStatus = defineInvokeEventa<LocalStatus>('eventa:invoke:memory:status')
export const memoryPolicy = defineInvokeEventa<LocalStatus, { generation: string, policy: LocalPolicy }>('eventa:invoke:memory:policy')
export const memoryManagement = defineInvokeEventa<ManagementReply, { generation: string, action: ManagementAction }>('eventa:invoke:memory:management')
