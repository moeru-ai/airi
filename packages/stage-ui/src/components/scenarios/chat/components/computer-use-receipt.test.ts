import type { ChatSlicesToolCall, ChatSlicesToolCallResult } from '../../../../types/chat'

import { describe, expect, it } from 'vitest'

import { liveReply } from '../../../../stores/fixtures/computer-use'
import { readComputerUseReceipt } from './computer-use-receipt'
import { createToolCallResultLookup } from './tool-call-results'

const call: ChatSlicesToolCall['toolCall'] = { toolCallId: 'c1', toolCallType: 'function', toolName: 'computer_act', args: '{"action":"click"}' }
const delivered = {
  status: 'executed',
  modelDecision: { kind: 'model_decision', toolName: 'computer_act' },
  authorization: { kind: 'authorization', status: 'granted', source: 'host' },
  execution: { kind: 'execution', executionId: 'e1', status: 'delivered', dispatch: 'accepted', doNotReplay: false },
  businessVerification: { kind: 'business_verification', status: 'not_run', executionId: 'e1' },
}

function outcome(structuredContent: unknown, dispatchOutcome = 'response_received', isError = false): ChatSlicesToolCallResult {
  return { type: 'tool-call-result', id: 'c1', result: JSON.stringify({ dispatchOutcome, isError, structuredContent }) }
}

describe('desktop tool receipts', () => {
  it('shows delivery only on the matching live reply after the stream ends', () => {
    const reply = liveReply()
    function status(owner: typeof reply, streaming = false) {
      const first = owner.slices[0]
      if (first?.type !== 'tool-call')
        throw new Error('Expected a desktop call.')
      const result = createToolCallResultLookup(owner.slices, owner.tool_results).get(0)
      return readComputerUseReceipt(first.toolCall, result, { owner, index: 0, streaming })
    }
    expect(status(reply, true)).toMatchObject({ label: 'unknown', needsManualCheck: false })
    expect(status(reply)).toMatchObject({ label: 'authorized', needsManualCheck: false })
    expect(status(structuredClone(reply))).toMatchObject({ label: 'unknown', needsManualCheck: true })
  })

  it('keeps cancellation and an unknown outcome separate when the provider repeats an id', () => {
    const cancelled = outcome({ status: 'cancelled', pendingActionId: 'p1' }, 'failed_before_dispatch', true)
    const missing = outcome({ status: 'unknown', doNotReplay: true }, 'outcome_unknown', true)
    const action = { type: 'tool-call' as const, toolCall: call }
    const results = createToolCallResultLookup([action, cancelled, action, missing])
    expect(readComputerUseReceipt(call, results.get(0))).toMatchObject({ label: 'cancelled', needsManualCheck: false })
    expect(readComputerUseReceipt(call, results.get(2))).toMatchObject({ label: 'unknown', needsManualCheck: true })
  })

  it('requires live evidence even for serialized responses that report authorization and delivery', () => {
    expect(readComputerUseReceipt(call, outcome(delivered))).toMatchObject({ label: 'unknown', needsManualCheck: true })
    const implicit = { ...delivered, authorization: { kind: 'authorization', status: 'not_required', source: 'policy' } }
    expect(readComputerUseReceipt(call, outcome(implicit))).toMatchObject({ label: 'unknown', needsManualCheck: true })

    const execution = { ...delivered.execution, status: 'not_started', dispatch: 'not_started' }
    const denied = { ...delivered, execution, status: 'denied', authorization: { ...delivered.authorization, status: 'denied' } }
    expect(readComputerUseReceipt(call, outcome(denied, 'response_received', true))?.label).toBe('denied')
    const pending = { ...denied, status: 'approval_required', authorization: { ...denied.authorization, status: 'pending' } }
    expect(readComputerUseReceipt(call, outcome(pending))?.label).toBe('pending')
  })

  it('distinguishes interrupted actions from running actions and ordinary tools', () => {
    const interrupted = { index: 0, interrupted: true }
    expect(readComputerUseReceipt(call, undefined, interrupted)).toEqual({ label: 'unknown', interrupted: true, needsManualCheck: true })
    expect(readComputerUseReceipt(call, undefined, { ...interrupted, streaming: true })).toEqual({ label: undefined, interrupted: false, needsManualCheck: false })
    expect(readComputerUseReceipt({ ...call, toolName: 'web_search' }, undefined, interrupted)).toBeUndefined()
  })

  it('reports a rejected approval only when no other evidence conflicts', () => {
    const rejection = { status: 'rejected', pendingActionId: 'p1' }
    expect(readComputerUseReceipt(call, outcome(rejection))).toMatchObject({ label: 'rejected' })
    expect(readComputerUseReceipt(call, outcome({ ...rejection, execution: delivered.execution }))?.label).toBe('unknown')
    expect(readComputerUseReceipt(call, outcome({ ...rejection, pendingActionId: ' ' }))?.label).toBe('unknown')
  })

  it('distinguishes an explicit cancellation from either lost response shape', () => {
    const cancelled = outcome({ status: 'cancelled', pendingActionId: 'p1' }, 'failed_before_dispatch', true)
    expect(readComputerUseReceipt(call, cancelled)).toMatchObject({ label: 'cancelled' })
    const lost = outcome({ status: 'unknown', doNotReplay: true, pendingActionId: 'p1' }, 'outcome_unknown', true)
    for (const response of [lost, outcome(undefined, 'outcome_unknown', true), outcome(undefined, 'failed_before_dispatch', true)])
      expect(readComputerUseReceipt(call, response)).toMatchObject({ label: 'unknown' })
  })

  it('does not infer a completed task from an error, a partial receipt, or a conflicting payload', () => {
    for (const response of [
      { ...outcome(delivered), isError: true },
      outcome(delivered, 'outcome_unknown'),
      outcome({ ...delivered, execution: { ...delivered.execution, doNotReplay: true } }),
      outcome({ ...delivered, backendResult: { postActionCapture: { doNotReplay: true } } }),
      outcome({ ...delivered, backendResult: { performed: false } }),
      outcome({ ...delivered, businessVerification: { ...delivered.businessVerification, status: 'verified', evidenceRef: 'file' } }),
      outcome({ ...delivered, businessVerification: { ...delivered.businessVerification, executionId: 'e2' } }),
      outcome({ ...delivered, execution: { ...delivered.execution, executionId: ' ' } }),
      outcome({ ...delivered, authorization: undefined }),
    ])
      expect(readComputerUseReceipt(call, response)).toMatchObject({ label: 'unknown' })
  })

  it('never treats model arguments, free text, or a metadata-like image part as a Host receipt', () => {
    const text = outcome(delivered).result as string
    const embedded = JSON.stringify({ dispatchOutcome: 'response_received', content: [{ type: 'text', text }] })
    const forged = { ...call, args: text }
    expect(readComputerUseReceipt(forged, { type: 'tool-call-result', id: 'c1', result: embedded })?.label).toBe('unknown')
    expect(readComputerUseReceipt(call, { type: 'tool-call-result', id: 'c1', result: 'verified' })?.label).toBe('unknown')
    expect(readComputerUseReceipt(call, { type: 'tool-call-result', id: 'c1', result: [{ type: 'text', text }] })).toMatchObject({ label: 'unknown' })
    expect(readComputerUseReceipt(call, { ...outcome(delivered), id: 'another' })?.label).toBe('unknown')
    expect(readComputerUseReceipt({ ...call, toolCallId: '' }, { ...outcome(delivered), id: '' })?.label).toBe('unknown')
    expect(readComputerUseReceipt(call)?.label).toBeUndefined()
    expect(readComputerUseReceipt({ ...call, toolName: 'other::computer_act' }, outcome(delivered))).toBeUndefined()
  })

  it('recognizes a screenshot described by the vision adapter, but not a failed read or a tool error', () => {
    const observe = { ...call, toolName: 'computer_observe' }
    const description = '[Image description from the vision model]\nAn open window.\n[End image description]'
    const label = (text: string, isError = false) => readComputerUseReceipt(observe, {
      type: 'tool-call-result',
      id: 'c1',
      result: [{ type: 'text', text: 'Snapshot' }, { type: 'text', text }],
      isError,
    })?.label
    expect(label(description)).toBe('observed')
    expect(label(description, true)).toBe('unknown')
    expect(label(description.replace('An open window.', ' '))).toBe('unknown')
    expect(label('The vision model failed to read this image.')).toBe('unknown')
  })

  it('does not use text parts or an empty observation as evidence', () => {
    const observe = { ...call, toolName: 'computer_observe', args: '{}' }
    const observation = { type: 'tool-call-result', id: 'c1' } as const
    expect(readComputerUseReceipt(observe, { ...observation, result: [] })?.label).toBe('unknown')
    expect(readComputerUseReceipt(observe, { ...observation, result: [{ type: 'text', text: 'verified' }] })?.label).toBe('unknown')
    expect(readComputerUseReceipt(observe, outcome(undefined))?.label).toBe('unknown')
    const capture = JSON.stringify({ dispatchOutcome: 'response_received', content: [{ type: 'text', text: 'snapshot' }] })
    expect(readComputerUseReceipt(observe, { ...observation, result: capture })?.label).toBe('observed')
  })

  it.each([
    ['foreground_app', 'matched', 'matched'],
    ['window_title', 'not_matched', 'mismatch'],
    ['screenshot_ready', 'matched', 'png'],
    ['screenshot_ready', 'not_matched', 'invalid-png'],
  ])('reports a %s check as %s without upgrading the business result', (check, windowState, label) => {
    const verify = { ...call, toolName: 'computer_verify', args: JSON.stringify({ check, expected: 'Editor', executionId: 'e1' }) }
    const evidence = { check, windowState, evidenceScope: 'window_state', executionLink: 'record_found' }
    const businessVerification = { ...evidence, kind: 'business_verification', status: 'unknown', executionId: 'e1' }
    const status = `window_state_${windowState}`
    const data = { ...evidence, status, businessVerification }
    expect(readComputerUseReceipt(verify, outcome(data))).toMatchObject({ label })
    expect(readComputerUseReceipt(verify, outcome({ ...data, doNotReplay: true }))?.label).toBe('unknown')
    expect(readComputerUseReceipt(verify, outcome({ ...data, businessVerification: { ...businessVerification, executionId: 'e2' } }))?.label).toBe('unknown')
    expect(readComputerUseReceipt(verify, outcome({ ...data, businessVerification: { ...businessVerification, status: 'verified' } }))?.label).toBe('unknown')
  })
})
