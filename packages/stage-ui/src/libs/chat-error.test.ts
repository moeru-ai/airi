import { APICallError } from '@xsai/shared'
import { describe, expect, it } from 'vitest'

import { chatErrorKindOf, isPaymentRequiredError } from './chat-error'

describe('chatErrorKindOf', () => {
  it('maps the origin of a failure to its card', () => {
    expect(chatErrorKindOf({ origin: 'setup' })).toBe('setup')
    expect(chatErrorKindOf({ origin: 'network' })).toBe('network')
    expect(chatErrorKindOf({ origin: 'network', timeout: true })).toBe('timeout')
    expect(chatErrorKindOf({ origin: 'agent-loop' })).toBe('agent-loop')
  })

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [402, 'no-credit'],
    [404, 'not-found'],
    [408, 'timeout'],
    [413, 'too-large'],
    [422, 'bad-request'],
    [429, 'rate-limit'],
    [500, 'server'],
    [504, 'timeout'],
  ] as const)('maps upstream status %i to %s, for the AIRI service and for a third-party one alike', (status, kind) => {
    expect(chatErrorKindOf({ origin: 'upstream', status })).toBe(kind)
    expect(chatErrorKindOf({ origin: 'upstream', status, official: true })).toBe(kind)
  })

  it('has no card for a status that is not an error', () => {
    expect(chatErrorKindOf({ origin: 'upstream', status: 302 })).toBeUndefined()
  })
})

describe('isPaymentRequiredError', () => {
  // https://github.com/moeru-ai/airi/issues/2655
  it('recognizes HTTP 402 and insufficient flux errors across structured and serialized shapes (Issue #2655)', () => {
    const apiError = new APICallError('Remote sent 402 response: {}', {
      response: new Response('{}', { status: 402 }),
      responseBody: '{}',
    })
    const wrapped = new Error('Voice send failed', { cause: { status: 402 } })
    const wrappedStringCause = new Error('Speech input failed', { cause: 'insufficient_flux' })
    const wrappedApiCause = new Error('Speech input failed', { cause: apiError })

    expect(isPaymentRequiredError(apiError)).toBe(true)
    expect(isPaymentRequiredError(wrapped)).toBe(true)
    expect(isPaymentRequiredError(wrappedStringCause)).toBe(true)
    expect(isPaymentRequiredError(wrappedApiCause)).toBe(true)
    expect(isPaymentRequiredError(new Error('Remote sent 402 response: {"error":"PAYMENT_REQUIRED","message":"Insufficient flux"}'))).toBe(true)
    expect(isPaymentRequiredError(new Error('HTTP/1.1 402 Payment Required'))).toBe(true)
    expect(isPaymentRequiredError(new Error('HTTP/2 402'))).toBe(true)
    expect(isPaymentRequiredError(new Error('Provider error status: 402'))).toBe(true)
    expect(isPaymentRequiredError(new Error('Upstream status=402'))).toBe(true)
    expect(isPaymentRequiredError(new Error('OpenRouter audio request failed: 402 {"error":"credits"}'))).toBe(true)
    expect(isPaymentRequiredError('insufficient_flux: top up')).toBe(true)
  })

  it('ignores non-payment errors and cyclic causes (Issue #2655)', () => {
    const cyclic: { message: string, cause?: unknown } = { message: 'Temporary error' }
    cyclic.cause = cyclic
    const rateLimited = new APICallError('Remote sent 429 response: {}', {
      response: new Response('{}', { status: 429 }),
      responseBody: '{}',
    })

    expect(isPaymentRequiredError(rateLimited)).toBe(false)
    expect(isPaymentRequiredError(new Error('Connection refused on port 4020'))).toBe(false)
    expect(isPaymentRequiredError(new Error('Failed to parse 402 bytes'))).toBe(false)
    expect(isPaymentRequiredError(new Error('Request failed: 4020'))).toBe(false)
    expect(isPaymentRequiredError(new Error('Failed to download 402 files'))).toBe(false)
    expect(isPaymentRequiredError(new Error('Failed 402 times'))).toBe(false)
    expect(isPaymentRequiredError(cyclic)).toBe(false)
    expect(isPaymentRequiredError(undefined)).toBe(false)
  })
})
