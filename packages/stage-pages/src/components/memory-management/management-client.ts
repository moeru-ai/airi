import type { ManagedMemory, ManagementAction, ManagementReply, MemoryKind, MemoryReference } from '@proj-airi/stage-shared/memory-management'
import type { Ref } from 'vue'

import { managementLimits } from '@proj-airi/stage-shared/memory-management'

export type { ManagedMemory, ManagementAction, ManagementQuery, ManagementReceipt, ManagementReply, ManagementStatus, MemoryKind, MemoryReference } from '@proj-airi/stage-shared/memory-management'

export interface MemoryManagementClient {
  scope: Readonly<Ref<string | undefined>>
  generation?: Readonly<Ref<string | undefined>>
  health: Readonly<Ref<'ready' | 'recovering' | 'unavailable'>>
  recallPaused?: Readonly<Ref<boolean>>
  capabilities: Readonly<Ref<{ semantic: boolean, kinds: readonly MemoryKind[] }>>
  request: (action: ManagementAction, signal?: AbortSignal) => Promise<ManagementReply>
  openSource?: (memory: ManagedMemory) => Promise<boolean>
  readReceiptIds?: (scope: string) => string[]
  writeReceiptIds?: (scope: string, receipts: string[]) => void
}

export const maxSelection = managementLimits.selection
export const pageSize = 25

export function memoryReference(memory: ManagedMemory): MemoryReference {
  return { item: memory.item, expectedRevision: memory.revision }
}
