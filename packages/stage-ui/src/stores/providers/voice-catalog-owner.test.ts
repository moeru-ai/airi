import type { VoiceCatalogLogin } from './voice-catalog-owner'

import { describe, expect, it } from 'vitest'

import { resolveVoiceCatalogOwner } from './voice-catalog-owner'

/** A compact JWT with the claims `{"jti":"token-1"}` and no signature. */
const jwt = 'eyJhbGciOiJFZERTQSJ9.eyJqdGkiOiJ0b2tlbi0xIn0.'
/** The same shape after a refresh, with the claims `{"jti":"token-2"}`. */
const refreshedJwt = 'eyJhbGciOiJFZERTQSJ9.eyJqdGkiOiJ0b2tlbi0yIn0.'

function createLogin(changes: Partial<VoiceCatalogLogin> = {}): VoiceCatalogLogin {
  return { isAuthenticated: true, userId: 'user-1', sessionId: 'token-1', sessionVersion: 1, accessToken: jwt, ...changes }
}

describe('resolveVoiceCatalogOwner', () => {
  // https://github.com/moeru-ai/airi/issues/3896
  it('keeps the owner when a refresh replaces the JWT and its session ID — Issue #3896', () => {
    expect(resolveVoiceCatalogOwner(createLogin({ sessionId: 'token-2', accessToken: refreshedJwt })))
      .toBe(resolveVoiceCatalogOwner(createLogin()))
  })

  it.each<[string, Partial<VoiceCatalogLogin>]>([
    ['a new sign-in advances the session version', { sessionVersion: 2 }],
    ['the user changes', { userId: 'user-2' }],
    ['the login ends', { isAuthenticated: false }],
  ])('changes the owner of a JWT login when %s', (_change, changes) => {
    expect(resolveVoiceCatalogOwner(createLogin(changes))).not.toBe(resolveVoiceCatalogOwner(createLogin()))
  })

  it.each([
    ['a cookie', null],
    ['an opaque token', 'opaque-session-token'],
  ])('changes the owner with the server session ID of %s login', (_credential, accessToken) => {
    const owner = resolveVoiceCatalogOwner(createLogin({ accessToken, sessionId: 'server-session-1' }))

    expect(resolveVoiceCatalogOwner(createLogin({ accessToken, sessionId: 'server-session-1' }))).toBe(owner)
    expect(resolveVoiceCatalogOwner(createLogin({ accessToken, sessionId: 'server-session-2' }))).not.toBe(owner)
  })
})
