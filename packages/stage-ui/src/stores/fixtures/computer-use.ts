import type { ChatAssistantMessage, ChatStreamEventContext, StreamingAssistantMessage } from '../../types/chat'

import { createLiveComputerUseReceipts, hasLiveInputDelivery } from '../live-computer-use-receipts'

export const context: ChatStreamEventContext = {
  sessionId: 'session',
  turnId: 'turn',
  message: { id: 'generation', role: 'user', content: '' },
  contexts: {},
  composedMessage: [],
}
export const attribution = { sessionId: context.sessionId, turnId: context.turnId, toolCallId: 'call' }

const deliveryText = JSON.stringify({
  dispatchOutcome: 'response_received',
  structuredContent: {
    status: 'executed',
    modelDecision: { kind: 'model_decision', toolName: 'computer_act' },
    authorization: { kind: 'authorization', source: 'host', status: 'granted' },
    execution: { kind: 'execution', executionId: 'e1', status: 'delivered', dispatch: 'accepted', doNotReplay: false },
    businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
  },
})

export function capturedReply(): StreamingAssistantMessage {
  return {
    role: 'assistant',
    id: 'reply',
    content: '',
    slices: [{ type: 'tool-call', toolCall: { toolName: 'computer_act', toolCallId: 'call', toolCallType: 'function', args: '{}' } }],
    tool_results: [{ id: 'call', result: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }, { type: 'text', text: deliveryText }] }],
    generationTranscript: {
      type: 'assistant',
      id: 'turn',
      status: 'completed',
      rounds: [{
        id: 'turn/0',
        modelCall: { model: 'fixture', finishReason: 'stop' },
        content: [{ type: 'tool', invocationId: 'turn/0/call' }],
        projectionIssues: [],
        toolInvocations: [{
          id: 'turn/0/call',
          callId: 'call',
          name: 'computer_act',
          arguments: '{}',
          execution: { status: 'succeeded', output: [{ type: 'image', url: 'data:image/png;base64,AA==' }, { type: 'text', text: deliveryText }] },
        }],
      }],
    },
  }
}

export function delivered(message: ChatAssistantMessage & { id?: string }) {
  const slice = message.slices[0]
  const result = message.tool_results[0]
  return slice?.type === 'tool-call' && hasLiveInputDelivery(message, 0, slice.toolCall, result && { type: 'tool-call-result', ...result })
}

/** A completed action for stories and storage tests. Each call owns new message objects. */
export function liveReply() {
  const receipts = createLiveComputerUseReceipts()
  const message = capturedReply()
  const stored = { ...message }
  receipts.begin(context, 'request')
  receipts.reserve('request', attribution)!('e1', true)
  receipts.bind('request', context, message, () => [stored])
  receipts.confirm(receipts.end('session', 'request', true)!)
  return stored
}
