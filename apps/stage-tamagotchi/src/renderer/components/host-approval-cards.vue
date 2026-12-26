<script setup lang="ts">
import { ChatApprovalCard } from '@proj-airi/stage-ui/components/scenarios/chat'
import { computed, inject, useTemplateRef } from 'vue'

import { hostApprovalsKey } from '../libs/host-approvals'

/**
 * The approval cards of the Desktop Host for a group of tool calls in a reply. The card is the approval card of the
 * reply, so a command or a desktop action asks the owner in the same place as other changes.
 */
const props = defineProps<{
  toolCallIds: string[]
}>()

const hostApprovals = inject(hostApprovalsKey, undefined)
const place = useTemplateRef<HTMLElement>('place')
hostApprovals?.trackPlace(place, () => props.toolCallIds)
const shown = computed(() => hostApprovals?.placedIn(props.toolCallIds) ?? [])
</script>

<template>
  <!-- The place stays in the layout with no card too, so the history can tell whether a card here is in view. -->
  <div ref="place" :class="[shown.length > 0 ? 'flex flex-col gap-2 pt-2' : '']">
    <div
      v-for="approval in shown"
      :key="approval.view.actionId"
      :data-host-approval="approval.view.actionId"
      :data-testid="`host-approval-${approval.view.kind === 'terminal' ? 'command' : 'computer-use'}`"
    >
      <ChatApprovalCard :calls="[{ toolCallId: approval.cardId, toolName: 'host-approval' }]" />
    </div>
  </div>
</template>
