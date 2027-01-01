import type { StreamingAssistantMessage } from '../../types/chat'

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

/** A reply with one completed desktop action and its screenshot. Each call owns new message objects. */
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
