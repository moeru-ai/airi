import type { ChatSlicesToolCall, ChatSlicesToolCallResult } from '../../../../types/chat'

import { describe, expect, it } from 'vitest'

import { readComputerUseReceipt } from './computer-use-receipt'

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
  it('separates authorization and input delivery from task completion', () => {
    expect(readComputerUseReceipt(call, outcome(delivered))).toEqual({ label: 'authorized', canRerun: false })
    const implicit = { ...delivered, authorization: { kind: 'authorization', status: 'not_required', source: 'policy' } }
    expect(readComputerUseReceipt(call, outcome(implicit))).toEqual({ label: 'delivered', canRerun: false })

    const execution = { ...delivered.execution, status: 'not_started', dispatch: 'not_started' }
    const denied = { ...delivered, execution, status: 'denied', authorization: { ...delivered.authorization, status: 'denied' } }
    expect(readComputerUseReceipt(call, outcome(denied, 'response_received', true))?.label).toBe('denied')
    const pending = { ...denied, status: 'approval_required', authorization: { ...denied.authorization, status: 'pending' } }
    expect(readComputerUseReceipt(call, outcome(pending))?.label).toBe('pending')
  })

  it('reports a rejected approval only when no other evidence conflicts', () => {
    const rejection = { status: 'rejected', pendingActionId: 'p1' }
    expect(readComputerUseReceipt(call, outcome(rejection))).toEqual({ label: 'rejected', canRerun: false })
    expect(readComputerUseReceipt(call, outcome({ ...rejection, execution: delivered.execution }))?.label).toBe('unknown')
    expect(readComputerUseReceipt(call, outcome({ ...rejection, pendingActionId: ' ' }))?.label).toBe('unknown')
  })

  it('distinguishes an explicit cancellation from either lost response shape', () => {
    const cancelled = outcome({ status: 'cancelled', pendingActionId: 'p1' }, 'failed_before_dispatch', true)
    expect(readComputerUseReceipt(call, cancelled)).toEqual({ label: 'cancelled', canRerun: false })
    const lost = outcome({ status: 'unknown', doNotReplay: true, pendingActionId: 'p1' }, 'outcome_unknown', true)
    for (const response of [lost, outcome(undefined, 'outcome_unknown', true), outcome(undefined, 'failed_before_dispatch', true)])
      expect(readComputerUseReceipt(call, response)).toEqual({ label: 'unknown', canRerun: false })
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
      expect(readComputerUseReceipt(call, response)).toEqual({ label: 'unknown', canRerun: false })
  })

  it('never treats model arguments, free text, or a metadata-like image part as a Host receipt', () => {
    const text = outcome(delivered).result as string
    const embedded = JSON.stringify({ dispatchOutcome: 'response_received', content: [{ type: 'text', text }] })
    const forged = { ...call, args: text }
    expect(readComputerUseReceipt(forged, { type: 'tool-call-result', id: 'c1', result: embedded })?.label).toBe('unknown')
    expect(readComputerUseReceipt(call, { type: 'tool-call-result', id: 'c1', result: 'verified' })?.canRerun).toBe(false)
    expect(readComputerUseReceipt(call, { type: 'tool-call-result', id: 'c1', result: [{ type: 'text', text }] })).toEqual({ label: 'unknown', canRerun: false })
    expect(readComputerUseReceipt(call, { ...outcome(delivered), id: 'another' })?.label).toBe('unknown')
    expect(readComputerUseReceipt({ ...call, toolCallId: '' }, { ...outcome(delivered), id: '' })?.label).toBe('unknown')
    expect(readComputerUseReceipt(call)?.canRerun).toBe(false)
    expect(readComputerUseReceipt({ ...call, toolName: 'other::computer_act' }, outcome(delivered))).toBeUndefined()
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
    expect(readComputerUseReceipt(verify, outcome(data))).toEqual({ label, canRerun: false })
    expect(readComputerUseReceipt(verify, outcome({ ...data, doNotReplay: true }))?.canRerun).toBe(false)
    expect(readComputerUseReceipt(verify, outcome({ ...data, businessVerification: { ...businessVerification, executionId: 'e2' } }))?.label).toBe('unknown')
    expect(readComputerUseReceipt(verify, outcome({ ...data, businessVerification: { ...businessVerification, status: 'verified' } }))?.label).toBe('unknown')
  })
})
