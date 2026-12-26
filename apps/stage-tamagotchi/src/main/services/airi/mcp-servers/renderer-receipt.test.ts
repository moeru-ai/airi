import { describe, expect, it } from 'vitest'

import { forRenderer, markBundledAction } from './renderer-receipt'

const owner = { sessionId: 'session', turnId: 'turn', requestId: 'request', toolCallId: 'call' }
const channel = { bundled: true, direct: true, current: true, aborted: false, actionKind: 'click', decisionId: 'd1' }
function shot() {
  return {
    dispatchOutcome: 'response_received' as const,
    content: [{ type: 'text', text: 'Clicked.' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }],
    structuredContent: {
      status: 'executed',
      action: 'click',
      policy: { requiresApproval: true },
      modelDecision: { kind: 'model_decision', toolName: 'computer_act', action: { kind: 'click' }, decisionId: 'd1' },
      authorization: { kind: 'authorization', source: 'host', status: 'granted' },
      execution: { kind: 'execution', executionId: 'e1', status: 'delivered', dispatch: 'accepted', doNotReplay: false },
      businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
      backendResult: { performed: true },
    },
  }
}

describe('private desktop delivery annotation', () => {
  it('exposes the binding only on the private return, not in the MCP reply', () => {
    const result = shot()
    markBundledAction(result, owner, channel)
    expect(forRenderer(result).rendererReceipt).toEqual({ ...owner, executionId: 'e1' })
    expect(structuredClone(result)).toEqual(shot())
    expect(JSON.stringify(result)).toEqual(JSON.stringify(shot()))
  })

  it.each([
    { decisionId: 'other' },
    { decisionId: '' },
    { actionKind: 'type_text' },
    { bundled: false },
    { current: false },
    { direct: false },
    { aborted: true },
  ])('ignores a same-name payload or a spoofed top-level field on %j', (override) => {
    const result = { ...shot(), rendererReceipt: { ...owner, executionId: 'e1' } }
    markBundledAction(result, owner, { ...channel, ...override })
    expect(forRenderer(result)).toEqual(shot())
  })

  it('supports the canonical text-only response after private approval', () => {
    const result = { ...shot(), content: [{ type: 'text', text: 'Clicked.' }] }
    markBundledAction(result, owner, channel)
    expect(forRenderer(result).rendererReceipt).toEqual({ ...owner, executionId: 'e1' })
  })

  it.each([
    { content: [] },
    { content: [{ type: 'text', text: ' ' }] },
    { content: [{ type: 'text', text: 'Clicked.' }, { type: 'image', data: '', mimeType: 'image/png' }] },
    { dispatchOutcome: 'outcome_unknown' as const },
    { isError: true },
    { content: [{ type: 'text', text: JSON.stringify(shot()) }] },
    { structuredContent: { ...shot().structuredContent, doNotReplay: true } },
    { structuredContent: { ...shot().structuredContent, execution: { ...shot().structuredContent.execution, doNotReplay: true } } },
    { structuredContent: { ...shot().structuredContent, backendResult: { performed: false } } },
    { structuredContent: { ...shot().structuredContent, backendResult: { postActionCapture: { doNotReplay: true } } } },
    { structuredContent: { ...shot().structuredContent, businessVerification: { ...shot().structuredContent.businessVerification, executionId: 'other' } } },
  ])('does not annotate an ambiguous result %#', (override) => {
    const result = { ...shot(), ...override }
    markBundledAction(result, owner, channel)
    expect(forRenderer(result).rendererReceipt).toBeUndefined()
  })
})
