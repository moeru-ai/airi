import { describe, expect, it } from 'vitest'

import { chatErrorKindOf } from './chat-error'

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
