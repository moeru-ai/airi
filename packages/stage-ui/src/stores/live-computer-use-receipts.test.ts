import type { ChatStreamEventContext, StreamingAssistantMessage } from '../types/chat'

import { describe, expect, it } from 'vitest'

import { createLiveComputerUseReceipts, hasLiveInputDelivery } from './live-computer-use-receipts'

const context: ChatStreamEventContext = {
  sessionId: 'session',
  turnId: 'turn',
  message: { id: 'generation', role: 'user', content: '' },
  contexts: {},
  composedMessage: [],
}
const attribution = { sessionId: context.sessionId, turnId: context.turnId, toolCallId: 'call' }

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

function capturedReply(): StreamingAssistantMessage {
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

function delivered(message: StreamingAssistantMessage) {
  const slice = message.slices[0]
  const result = message.tool_results[0]
  return slice?.type === 'tool-call' && hasLiveInputDelivery(message, 0, slice.toolCall, result && { type: 'tool-call-result', ...result })
}

describe('live Computer Use input delivery', () => {
  function start() {
    const receipts = createLiveComputerUseReceipts()
    const message = capturedReply()
    const stored = { ...message }
    receipts.begin(context, 'request')
    const accept = receipts.reserve('request', attribution)
    return { receipts, message, stored, accept }
  }

  it('requires the original local reply plus a completed, current generation', () => {
    const { receipts, message, stored, accept } = start()
    const original = JSON.stringify(stored)
    accept!('e1', true)
    receipts.bind('request', context, message, [stored])
    expect(delivered(stored)).toBe(false)
    receipts.end('session', 'request', true)
    expect(delivered(stored)).toBe(true)
    expect(JSON.stringify(stored)).toBe(original)
    expect(delivered(structuredClone(stored))).toBe(false)
    expect(delivered({ ...stored })).toBe(false)
    receipts.begin({ ...context, turnId: 'other' }, 'later')
    expect(delivered(stored)).toBe(false)
  })

  it.each(['call', 'result', 'invocation', 'projection', 'missing', 'interrupted', 'elsewhere', 'inline', 'replaced', 'failed', 'duplicate'] as const)('rejects a %s conflict', (kind) => {
    const { receipts, message, stored, accept } = start()
    const turn = message.generationTranscript!
    const round = turn.rounds[0]!
    switch (kind) {
      case 'call': stored.slices.push(stored.slices[0]!)
        break
      case 'result': stored.tool_results.push(stored.tool_results[0]!)
        break
      case 'invocation': turn.rounds.push({ ...round, id: 'turn/1' })
        break
      case 'projection': round.projectionIssues.push('ambiguous')
        break
      case 'missing': stored.tool_results.length = 0
        break
      case 'interrupted': stored.interrupted = true
        break
      case 'elsewhere': turn.id = 'wrong'
        break
      case 'inline': stored.slices.push({ type: 'tool-call-result', id: 'call', result: 'ok' })
        break
      case 'replaced': stored.tool_results = structuredClone(message.tool_results)
        break
      case 'failed': round.toolInvocations[0]!.execution = { status: 'cancelled' }
        break
      case 'duplicate': receipts.reserve('request', attribution)
        break
    }
    accept!('e1', true)
    receipts.bind('request', context, message, [stored])
    receipts.end('session', 'request', true)
    expect(delivered(stored)).toBe(false)
  })

  it.each(['cancelled', 'wrong request', 'wrong source', 'wrong session', 'wrong execution id', 'wrong projection kind', 'wrong turn', 'late promise', 'superseded', 'replacement after bind', 'reset'] as const)('rejects %s', (kind) => {
    const { receipts, message, stored, accept } = start()
    const source = { ...context }
    if (kind === 'wrong source')
      source.message = { ...context.message, id: 'another-generation' }
    if (kind === 'wrong session')
      source.sessionId = 'other'
    if (kind === 'wrong turn')
      source.turnId = 'other'
    if (kind === 'superseded')
      receipts.begin(context, 'later')
    if (kind !== 'late promise')
      accept!(kind === 'wrong execution id' ? 'other' : 'e1', kind !== 'wrong projection kind')
    receipts.bind(kind === 'wrong request' ? 'wrong' : 'request', source, message, [stored])
    if (kind === 'late promise')
      accept!('e1', true)
    receipts.end('session', 'request', kind !== 'cancelled')
    if (kind === 'replacement after bind')
      stored.tool_results = structuredClone(stored.tool_results)
    if (kind === 'reset')
      receipts.reset()
    expect(delivered(stored)).toBe(false)
  })
})
