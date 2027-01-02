import { HttpError, XSAIError } from '@xsai/shared'
import { describe, expect, it } from 'vitest'

import { ContextAdmissionError } from '../messages/context-token-usage'
import { DecisionStop } from './decision-budget'
import { ChatSetupError, classifyFailure, NetworkFailure } from './failure'

describe('classifyFailure', () => {
  it('tags each failure by where it was thrown', () => {
    const upstream = new HttpError({ body: '{}', headers: new Headers(), status: 413 })
    expect(classifyFailure(upstream)).toEqual({ origin: 'upstream', status: 413 })
    expect(classifyFailure(new ChatSetupError('No chat provider'))).toEqual({ origin: 'setup' })
    expect(classifyFailure(new NetworkFailure(new TypeError('Failed to fetch')))).toEqual({ origin: 'network' })
    expect(classifyFailure(new XSAIError('network-error', 'Failed to fetch', { cause: new TypeError('Failed to fetch') }))).toEqual({ origin: 'network' })
    expect(classifyFailure(new DOMException('No response within 75000 ms', 'TimeoutError'))).toEqual({ origin: 'network', timeout: true })
    expect(classifyFailure(new ContextAdmissionError({ inputTokens: 10, outputReserveTokens: 0, contextWindowTokens: 5, source: 'estimated', model: 'model-a', providerId: 'live' }))).toEqual({ origin: 'agent-loop' })
    expect(classifyFailure(new DecisionStop({ type: 'assistant', id: 't', status: 'completed', rounds: [] }, { type: 'step-limit', maxSteps: 30, completedSteps: 30 }))).toEqual({ origin: 'agent-loop' })
  })

  it('leaves an error of no known origin untagged, whatever its text says', () => {
    expect(classifyFailure(new Error('Remote sent 413 response: {}'))).toBeUndefined()
    // A TypeError outside the provider request is a bug, not a network failure.
    expect(classifyFailure(new TypeError('Failed to fetch'))).toBeUndefined()
  })
})
