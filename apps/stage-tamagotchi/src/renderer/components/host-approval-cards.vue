<script setup lang="ts">
import type { HostApproval } from '../libs/host-approvals'

import { ChatApprovalCard } from '@proj-airi/stage-ui/components/scenarios/chat'
import { computed, inject } from 'vue'

import { hostApprovalsKey } from '../libs/host-approvals'

/**
 * The approval cards of the Desktop Host for a group of tool calls in a reply, or for the actions that `approvals`
 * names. The card is the approval card of the reply, so a command or a desktop action asks the owner in the same place
 * as other changes.
 */
const props = defineProps<{
  toolCallIds?: string[]
  approvals?: HostApproval[]
}>()

const hostApprovals = inject(hostApprovalsKey, undefined)
// The history mounts this addon only for the rows that it renders.
if (props.toolCallIds)
  hostApprovals?.trackRendered(() => props.toolCallIds ?? [])
const shown = computed(() => props.approvals ?? hostApprovals?.placedIn(props.toolCallIds ?? []) ?? [])
</script>

<template>
  <div
    v-for="approval in shown"
    :key="approval.view.actionId"
    :data-host-approval="approval.view.actionId"
    :data-testid="`host-approval-${approval.view.kind === 'terminal' ? 'command' : 'computer-use'}`"
  >
    <ChatApprovalCard :calls="[{ toolCallId: approval.cardId, toolName: 'host-approval' }]" />
  </div>
</template>
