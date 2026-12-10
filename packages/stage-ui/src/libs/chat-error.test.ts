import { describe, expect, it } from 'vitest'

import { DRAW_CARD_TOOL_NAME } from '../tools/draw-card'
import { chatErrorNoticeText, isRecoverableChatError, summarizeChatError } from './chat-error'

describe('summarizeChatError', () => {
  it('reads the status and the message of a provider response', () => {
    expect(summarizeChatError('Remote sent 413 response: {"error":"PAYLOAD_TOO_LARGE","message":"Payload Too Large"}'))
      .toEqual({ kind: 'too-large', status: 413, serviceMessage: 'Payload Too Large' })
  })

  it('prefers the nested OpenAI error message', () => {
    expect(summarizeChatError('Remote sent 400 response: {"error":{"message":"This model is not available in your region.","code":"region_not_supported"}}'))
      .toEqual({ kind: 'bad-request', status: 400, serviceMessage: 'This model is not available in your region.' })
  })

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [402, 'no-credit'],
    [404, 'not-found'],
    [429, 'rate-limit'],
    [500, 'server'],
    [503, 'server'],
    [504, 'timeout'],
    [422, 'bad-request'],
  ] as const)('sorts status %i as %s', (status, kind) => {
    expect(summarizeChatError(`Remote sent ${status} response: {}`)?.kind).toBe(kind)
  })

  it('cuts a long service message to one short line', () => {
    const summary = summarizeChatError(`Remote sent 400 response: {"message":"${'x'.repeat(500)}"}`)
    expect(summary?.serviceMessage).toHaveLength(198)
    expect(summary?.serviceMessage?.endsWith('…')).toBe(true)
  })

  it('keeps a short plain-text body and drops an HTML page', () => {
    expect(summarizeChatError('Remote sent 502 response: Bad Gateway')?.serviceMessage).toBe('Bad Gateway')
    expect(summarizeChatError('Remote sent 502 response: <html><body>Bad Gateway</body></html>')?.serviceMessage).toBeUndefined()
  })

  it('recognizes a request timeout and a failed fetch', () => {
    expect(summarizeChatError('No response within 75000 ms')).toEqual({ kind: 'timeout' })
    expect(summarizeChatError('Failed to fetch')).toEqual({ kind: 'network' })
    expect(summarizeChatError('Load failed')).toEqual({ kind: 'network' })
  })

  it('leaves an unknown error to the raw text', () => {
    expect(summarizeChatError('Failed to resolve chat provider "mock-provider"')).toBeUndefined()
    expect(summarizeChatError('Remote sent 302 response: ')).toBeUndefined()
    expect(summarizeChatError('')).toBeUndefined()
  })
})

describe('isRecoverableChatError', () => {
  it('recovers from a request that was too large or had rejected content', () => {
    expect(isRecoverableChatError(summarizeChatError('Remote sent 413 response: {"message":"Payload Too Large"}'))).toBe(true)
    expect(isRecoverableChatError(summarizeChatError('Remote sent 400 response: {"error":{"message":"This model\'s maximum context length is 128000 tokens."}}'))).toBe(true)
    expect(isRecoverableChatError(summarizeChatError('Remote sent 400 response: {"error":{"message":"Invalid image data"}}'))).toBe(true)
  })

  it('does not recover when the account, the service, or the network failed', () => {
    expect(isRecoverableChatError(summarizeChatError('Remote sent 401 response: {}'))).toBe(false)
    expect(isRecoverableChatError(summarizeChatError('Remote sent 429 response: {}'))).toBe(false)
    expect(isRecoverableChatError(summarizeChatError('Remote sent 503 response: {}'))).toBe(false)
    expect(isRecoverableChatError(summarizeChatError('Remote sent 400 response: {"error":{"message":"This model is not available in your region."}}'))).toBe(false)
    expect(isRecoverableChatError(summarizeChatError('Failed to fetch'))).toBe(false)
    expect(isRecoverableChatError(summarizeChatError('Something else broke'))).toBe(false)
  })
})

describe('chatErrorNoticeText', () => {
  it('asks for a card and keeps the error short', () => {
    const text = chatErrorNoticeText(`Remote sent 413 response: ${'x'.repeat(1000)}`)
    expect(text).toContain(DRAW_CARD_TOOL_NAME)
    expect(text).toContain('Remote sent 413 response')
    expect(text.length).toBeLessThan(1500)
  })
})
