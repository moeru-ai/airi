import type { PendingOperation, StructuredTaskState } from '@proj-airi/computer-use-mcp'
import type { CompletionCheck } from '@proj-airi/core-agent'

import type { InventoryCheck } from '../../../../shared/eventa/dual-path'

import { formatGracefulPauseMessage } from './fact-skeleton'

export interface GeneralCompletionInput {
  inventoryCheck?: InventoryCheck
  activePending?: PendingOperation
  taskState: StructuredTaskState
  turnMutations: number
  turnVerificationsAfterLastMutation: number
  nudgesIssued: number
}

/**
 * General completion verifier for tool-using chat turns.
 * Never fabricates 'verified' without independent host proof.
 */
export function evaluateGeneralCompletion(input: GeneralCompletionInput): CompletionCheck {
  if (input.inventoryCheck)
    return input.inventoryCheck

  if (input.activePending) {
    return {
      status: 'blocked',
      text: formatGracefulPauseMessage({
        kind: 'pending_write_lock',
        taskState: input.taskState,
        activePending: input.activePending,
      }),
    }
  }

  if (input.turnMutations > 0 && input.turnVerificationsAfterLastMutation === 0 && input.nudgesIssued < 1) {
    return {
      status: 'incomplete',
      remaining: 1,
      text: formatGracefulPauseMessage({
        kind: 'unverified_mutation',
        taskState: input.taskState,
      }),
    }
  }

  const unresolvedCount = input.taskState.pendingObligations.filter(item => item.status === 'open').length
  if (unresolvedCount > 0 && input.nudgesIssued < 2) {
    return {
      status: 'incomplete',
      remaining: unresolvedCount,
      text: formatGracefulPauseMessage({
        kind: 'open_obligations',
        taskState: input.taskState,
        remainingCount: unresolvedCount,
      }),
    }
  }

  return { status: 'pass' }
}
