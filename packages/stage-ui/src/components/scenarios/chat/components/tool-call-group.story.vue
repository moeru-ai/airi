<script setup lang="ts">
import type { ChatSlicesToolCallResult } from '../../../../types/chat'
import type { ToolCallGroupItem } from './tool-call-group'

import AssistantItem from './assistant-item.vue'
import ChatToolCallGroup from './tool-call-group.vue'

import { capturedReply, liveReply } from '../../../../stores/fixtures/computer-use'
import { COMPOSIO_REQUEST_CONNECTION_TOOL_NAME } from '../../../../tools/composio'
import { builtinToolCallWidgets } from './tool-call-widgets'

const items: ToolCallGroupItem[] = [
  { sliceIndex: 0, key: 'light#0', toolCall: { toolCallId: 'light', toolCallType: 'function', toolName: 'home_assistant_call_service', args: '{"domain":"light","service":"turn_off","entity_id":"light.bedroom"}' } },
  { sliceIndex: 1, key: 'spark#0', toolCall: { toolCallId: 'spark', toolCallType: 'function', toolName: 'builtIn_emitSparkCommand', args: '{"destinations":["minecraft"],"intent":"action"}' } },
  { sliceIndex: 2, key: 'search#0', toolCall: { toolCallId: 'search', toolCallType: 'function', toolName: 'web_search', args: 'village route' } },
]

const done: Record<number, ChatSlicesToolCallResult> = {
  0: { type: 'tool-call-result', id: 'light', result: '{"ok":true}' },
  1: { type: 'tool-call-result', id: 'spark', result: 'sent' },
  2: { type: 'tool-call-result', id: 'search', result: [{ type: 'text', text: 'Follow the river north.' }] },
}
const failed: Record<number, ChatSlicesToolCallResult> = { ...done, 1: { type: 'tool-call-result', id: 'spark', isError: true, result: 'The module did not respond.' } }
const running: Record<number, ChatSlicesToolCallResult> = { 0: done[0]! }

const live = liveReply()
const reopened = capturedReply()
const action = { sliceIndex: 0, key: 'call#0', toolCall: { toolCallId: 'call', toolCallType: 'function' as const, toolName: 'computer_act', args: '{}' } }
const checks: ToolCallGroupItem[] = [
  action,
  { sliceIndex: 1, key: 'observe#0', toolCall: { toolCallId: 'observe', toolCallType: 'function', toolName: 'computer_observe', args: '{}' } },
  { sliceIndex: 2, key: 'verify#0', toolCall: { toolCallId: 'verify', toolCallType: 'function', toolName: 'computer_verify', args: '{"check":"window_title","expected":"Editor"}' } },
]
const windowCheck = { check: 'window_title', windowState: 'matched', evidenceScope: 'window_state' }
const evidence: ChatSlicesToolCallResult[] = [
  { type: 'tool-call-result', ...reopened.tool_results[0]! },
  { type: 'tool-call-result', id: 'observe', result: [{ type: 'text', text: '[Image description from the vision model]\nAn editor window.\n[End image description]' }] },
  { type: 'tool-call-result', id: 'verify', result: JSON.stringify({
    dispatchOutcome: 'response_received',
    structuredContent: {
      status: 'window_state_matched',
      ...windowCheck,
      businessVerification: { ...windowCheck, kind: 'business_verification', status: 'unknown' },
    },
  }) },
]
const repeated = [action, { ...action, sliceIndex: 1, key: 'call#1' }, items[2]!]
const mixed: ChatSlicesToolCallResult[] = [
  { type: 'tool-call-result', id: 'call', result: JSON.stringify({ dispatchOutcome: 'failed_before_dispatch', isError: true, structuredContent: { status: 'cancelled', pendingActionId: 'pending' } }) },
  evidence[0]!,
  { type: 'tool-call-result', id: 'search', isError: true, result: 'Timeout' },
]
const composioConnectItem: ToolCallGroupItem = {
  sliceIndex: 0,
  key: 'composio-connect#0',
  toolCall: {
    toolCallId: 'composio-connect',
    toolCallType: 'function',
    toolName: COMPOSIO_REQUEST_CONNECTION_TOOL_NAME,
    args: '{"toolkit":"github","reason":"Connect GitHub to check open pull requests.","follow_up_prompt":"Show open pull requests assigned to me"}',
  },
}
const composioConnectResult: ChatSlicesToolCallResult = {
  type: 'tool-call-result',
  id: 'composio-connect',
  result: JSON.stringify({
    status: 'connection_requested',
    toolkit: 'github',
    name: 'GitHub',
    reason: 'Connect GitHub to check open pull requests and repository updates for you.',
    followUpPrompt: 'Show open pull requests assigned to me',
  }),
}
</script>

<template>
  <Story title="Tool Call Group" group="chat" :layout="{ type: 'grid', width: 512, height: 200 }">
    <Variant id="states" title="One call, running, settled, and failed">
      <div :class="['flex flex-col gap-4']">
        <ChatToolCallGroup :items="items.slice(0, 1)" :result-of="index => done[index]" :widgets="builtinToolCallWidgets" />
        <ChatToolCallGroup :items="items.slice(0, 2)" :result-of="index => running[index]" :widgets="builtinToolCallWidgets" />
        <ChatToolCallGroup :items="items" :result-of="index => done[index]" :widgets="builtinToolCallWidgets" />
        <ChatToolCallGroup :items="items" :result-of="index => failed[index]" :widgets="builtinToolCallWidgets" />
      </div>
    </Variant>
    <Variant id="desktop" title="Desktop input, live and reopened">
      <div :class="['flex flex-col gap-4']">
        <AssistantItem label="AIRI" :message="live" />
        <AssistantItem label="AIRI" :message="reopened" />
      </div>
    </Variant>
    <Variant id="desktop-recovery" title="Running, interrupted, checked and repeated calls">
      <div :class="['flex flex-col gap-4']">
        <ChatToolCallGroup :items="[action]" :result-of="() => undefined" :widgets="builtinToolCallWidgets" streaming />
        <ChatToolCallGroup :items="[action]" :result-of="() => undefined" :widgets="builtinToolCallWidgets" interrupted />
        <ChatToolCallGroup :items="checks" :result-of="index => evidence[index]" :widgets="builtinToolCallWidgets" />
        <ChatToolCallGroup :items="repeated" :result-of="index => mixed[index]" :widgets="builtinToolCallWidgets" />
      </div>
    </Variant>
    <Variant id="composio-connect" title="External app inline connection card">
      <div :class="['flex max-w-lg flex-col gap-4 p-4']">
        <ChatToolCallGroup :items="[composioConnectItem]" :result-of="() => composioConnectResult" :widgets="builtinToolCallWidgets" />
      </div>
    </Variant>
  </Story>
</template>
