import type { InternalRequestSigner } from '@proj-airi/backend-shared/internal-auth'

import type { Database } from '../db'
import type { RequestAuthSession } from '../request-auth'

import { INTERNAL_AUTH_HEADER, INTERNAL_SCOPES, INTERNAL_SERVICES } from '@proj-airi/backend-shared/internal-auth'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveRequestAuth } from '../request-auth'

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => 'mock-jwks'),
  errors: {
    JWKSTimeout: class JWKSTimeout extends Error {},
  },
  jwtVerify: vi.fn(),
}))

const { createRemoteJWKSet, errors, jwtVerify } = await import('jose')
const mockedCreateRemoteJWKSet = vi.mocked(createRemoteJWKSet)
const mockedJwtVerify = vi.mocked(jwtVerify)

const mockEnv = {
  AUTH_SERVER_URL: 'https://api.airi.build',
  TEST_AUTH_TOKEN: '',
  TEST_AUTH_USER_ID: 'test-user',
  TEST_AUTH_USER_EMAIL: 'test@example.com',
  TEST_AUTH_USER_NAME: 'Test User',
} as const

function createUser(overrides: Partial<RequestAuthSession['user']> = {}): RequestAuthSession['user'] {
  const now = new Date()
  return {
    id: 'user-1',
    email: 'user@example.com',
    name: 'User',
    emailVerified: true,
    image: null,
    banned: false,
    banReason: null,
    banExpires: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function createDb(user: RequestAuthSession['user'] | null, failure?: Error): Database {
  return {
    query: {
      user: {
        findFirst: vi.fn(async () => {
          if (failure)
            throw failure
          return user
        }),
      },
    },
  } as unknown as Database
}

function mockValidJwt(subject = 'user-1') {
  const iat = Math.floor(Date.now() / 1000)
  const exp = iat + 3600
  mockedJwtVerify.mockResolvedValue({
    payload: { sub: subject, iat, exp, jti: 'jwt-token-id' },
    protectedHeader: { alg: 'RS256' },
    key: new Uint8Array(),
  })
  return { iat, exp }
}

describe('resolveRequestAuth', () => {
  beforeEach(() => {
    mockedJwtVerify.mockReset()
    mockedCreateRemoteJWKSet.mockClear()
  })

  it('verifies access tokens against the public API issuer and audience', async () => {
    const { iat, exp } = mockValidJwt()
    const user = createUser()

    const result = await resolveRequestAuth(
      createDb(user),
      mockEnv,
      new Headers({ Authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.test.sig' }),
    )

    expect(mockedCreateRemoteJWKSet).toHaveBeenCalledWith(new URL('https://api.airi.build/api/auth/jwks'))
    expect(mockedJwtVerify).toHaveBeenCalledWith('eyJhbGciOiJSUzI1NiJ9.test.sig', 'mock-jwks', {
      issuer: 'https://api.airi.build/api/auth',
      audience: 'https://api.airi.build',
    })
    expect(result).toEqual({
      user,
      session: {
        id: 'jwt-token-id',
        userId: 'user-1',
        token: 'eyJhbGciOiJSUzI1NiJ9.test.sig',
        createdAt: new Date(iat * 1000),
        updatedAt: new Date(iat * 1000),
        expiresAt: new Date(exp * 1000),
        ipAddress: null,
        userAgent: null,
      },
    })
  })

  it('fetches JWKS privately while preserving the public issuer contract', async () => {
    mockValidJwt()

    await resolveRequestAuth(
      createDb(createUser()),
      {
        ...mockEnv,
        AUTH_SERVER_INTERNAL_URL: 'http://auth:3000',
      },
      new Headers({ Authorization: 'Bearer jwt' }),
    )

    expect(mockedCreateRemoteJWKSet).toHaveBeenCalledWith(new URL('http://auth:3000/api/auth/jwks'))
    expect(mockedJwtVerify).toHaveBeenCalledWith('jwt', 'mock-jwks', {
      issuer: 'https://api.airi.build/api/auth',
      audience: 'https://api.airi.build',
    })
  })

  it('rejects a banned principal after signature verification', async () => {
    mockValidJwt()
    const result = await resolveRequestAuth(
      createDb(createUser({ banned: true, banExpires: null })),
      mockEnv,
      new Headers({ Authorization: 'Bearer jwt' }),
    )
    expect(result).toBeNull()
  })

  it('accepts a principal whose temporary ban has expired', async () => {
    mockValidJwt()
    const user = createUser({ banned: true, banExpires: new Date(Date.now() - 1000) })
    const result = await resolveRequestAuth(
      createDb(user),
      mockEnv,
      new Headers({ Authorization: 'Bearer jwt' }),
    )
    expect(result?.user).toEqual(user)
  })

  it('returns the configured test principal without querying JWKS', async () => {
    const result = await resolveRequestAuth(
      createDb(null),
      {
        ...mockEnv,
        TEST_AUTH_TOKEN: 'test-secret',
        TEST_AUTH_USER_ID: 'test-user-1',
        TEST_AUTH_USER_EMAIL: 'Test@Example.com',
        TEST_AUTH_USER_NAME: 'Local Test User',
      },
      new Headers({ Authorization: 'Bearer test-secret' }),
    )

    expect(result?.user.id).toBe('test-user-1')
    expect(result?.user.email).toBe('test@example.com')
    expect(mockedJwtVerify).not.toHaveBeenCalled()
  })

  it('returns null for missing, invalid, or subjectless bearer tokens', async () => {
    expect(await resolveRequestAuth(createDb(null), mockEnv, new Headers())).toBeNull()

    mockedJwtVerify.mockRejectedValueOnce(new Error('invalid signature'))
    expect(await resolveRequestAuth(
      createDb(null),
      mockEnv,
      new Headers({ Authorization: 'Bearer invalid' }),
    )).toBeNull()

    mockedJwtVerify.mockResolvedValueOnce({
      payload: { exp: Math.floor(Date.now() / 1000) + 3600 },
      protectedHeader: { alg: 'RS256' },
      key: new Uint8Array(),
    })
    expect(await resolveRequestAuth(
      createDb(null),
      mockEnv,
      new Headers({ Authorization: 'Bearer subjectless' }),
    )).toBeNull()
  })

  it('propagates temporary JWKS failures', async () => {
    mockedJwtVerify.mockRejectedValueOnce(new TypeError('fetch failed'))

    await expect(resolveRequestAuth(
      createDb(null),
      mockEnv,
      new Headers({ Authorization: 'Bearer valid-token' }),
    )).rejects.toThrow('fetch failed')
  })

  // https://github.com/moeru-ai/airi/pull/2309#discussion_r3818708556
  it('propagates JWKS timeouts so WebSocket clients can retry', async () => {
    mockedJwtVerify.mockRejectedValueOnce(new errors.JWKSTimeout())

    await expect(resolveRequestAuth(
      createDb(null),
      mockEnv,
      new Headers({ Authorization: 'Bearer valid-token' }),
    )).rejects.toBeInstanceOf(errors.JWKSTimeout)
  })

  it('propagates database failures after JWT verification', async () => {
    mockValidJwt()
    await expect(resolveRequestAuth(
      createDb(null, new Error('database unavailable')),
      mockEnv,
      new Headers({ Authorization: 'Bearer valid-token' }),
    )).rejects.toThrow('database unavailable')
  })

  it('resolves a Better Auth session cookie via the signed internal Auth endpoint and forwards refreshed Set-Cookie', async () => {
    const user = createUser()
    const refreshedCookie = '__Secure-better-auth.session_token=renewed; Path=/; HttpOnly; Secure; SameSite=Lax'
    const fetchRequest = vi.fn(async () => new Response(JSON.stringify({
      userId: user.id,
      sessionId: 'cookie-session-1',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      expiresAt: '2026-06-08T00:00:00.000Z',
    }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': refreshedCookie,
      },
    }))
    const signRequest = vi.fn<InternalRequestSigner['signRequest']>(async () => ({
      token: 'signed-internal-jwt',
      jti: 'jti-1',
      headers: { [INTERNAL_AUTH_HEADER]: 'Bearer signed-internal-jwt' },
    }))
    const internalRequestSigner: InternalRequestSigner = { signRequest }
    const onSetCookie = vi.fn()

    const result = await resolveRequestAuth(
      createDb(user),
      { ...mockEnv, AUTH_SERVER_INTERNAL_URL: 'http://auth:3000' },
      new Headers({
        'Cookie': '__Secure-better-auth.session_token=signed-cookie',
        'Origin': 'https://airi.moeru.ai',
        'Sec-Fetch-Site': 'same-origin',
      }),
      {
        method: 'POST',
        onSetCookie,
        internalRequestSigner,
        fetchRequest: fetchRequest as unknown as typeof fetch,
      },
    )

    expect(signRequest).toHaveBeenCalledTimes(1)
    expect(signRequest.mock.calls[0]?.[0]).toMatchObject({
      method: 'GET',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })
    expect(fetchRequest).toHaveBeenCalledTimes(1)
    const [url, init] = fetchRequest.mock.calls[0] as unknown as [URL, RequestInit]
    expect(url.toString()).toBe('http://auth:3000/internal/auth/session')
    expect(init.headers).toEqual({
      [INTERNAL_AUTH_HEADER]: 'Bearer signed-internal-jwt',
      cookie: '__Secure-better-auth.session_token=signed-cookie',
    })
    expect(onSetCookie).toHaveBeenCalledExactlyOnceWith([refreshedCookie])
    expect(result).toEqual({
      user,
      session: {
        id: 'cookie-session-1',
        token: '',
        userId: 'user-1',
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        updatedAt: new Date('2026-06-01T00:00:00.000Z'),
        expiresAt: new Date('2026-06-08T00:00:00.000Z'),
        ipAddress: null,
        userAgent: null,
      },
    })

    // Without an onSetCookie handler (for example on WebSocket upgrades), request read-only verification.
    await resolveRequestAuth(
      createDb(user),
      { ...mockEnv, AUTH_SERVER_INTERNAL_URL: 'http://auth:3000' },
      new Headers({
        Cookie: '__Secure-better-auth.session_token=signed-cookie',
        Origin: 'https://airi.moeru.ai',
      }),
      {
        requireTrustedOriginForCookie: true,
        internalRequestSigner,
        fetchRequest: fetchRequest as unknown as typeof fetch,
      },
    )
    const [wsLookupUrl] = fetchRequest.mock.calls[1] as unknown as [URL, RequestInit]
    expect(wsLookupUrl.toString()).toBe('http://auth:3000/internal/auth/session?disableRefresh=true')

    // Fails closed when internalRequestSigner is omitted for cookie lookups.
    await expect(resolveRequestAuth(
      createDb(user),
      { ...mockEnv, AUTH_SERVER_INTERNAL_URL: 'http://auth:3000' },
      new Headers({ Cookie: '__Secure-better-auth.session_token=signed-cookie' }),
      { fetchRequest: fetchRequest as unknown as typeof fetch },
    )).rejects.toThrow('Internal request signer is required for cookie session lookup')
  })

  it('skips internal cookie lookup for unrelated cookies and keeps Bearer priority', async () => {
    const fetchRequest = vi.fn()
    expect(await resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({ Cookie: 'theme=dark' }),
      { fetchRequest: fetchRequest as unknown as typeof fetch },
    )).toBeNull()
    expect(fetchRequest).not.toHaveBeenCalled()

    mockValidJwt()
    const bearerResult = await resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({
        Authorization: 'Bearer jwt',
        Cookie: 'better-auth.session_token=signed-cookie',
      }),
      { fetchRequest: fetchRequest as unknown as typeof fetch },
    )
    expect(bearerResult?.user.id).toBe('user-1')
    expect(fetchRequest).not.toHaveBeenCalled()
  })

  it('enforces CSRF and CSWSH origin rules on cookie-authenticated requests', async () => {
    const fetchRequest = vi.fn()

    expect(await resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({
        'Cookie': 'better-auth.session_token=signed-cookie',
        'Origin': 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      }),
      { method: 'POST', fetchRequest: fetchRequest as unknown as typeof fetch },
    )).toBeNull()

    expect(await resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({
        Cookie: 'better-auth.session_token=signed-cookie',
      }),
      { requireTrustedOriginForCookie: true, fetchRequest: fetchRequest as unknown as typeof fetch },
    )).toBeNull()

    expect(await resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({
        Cookie: 'better-auth.session_token=signed-cookie',
        Origin: 'https://evil.example',
      }),
      { requireTrustedOriginForCookie: true, fetchRequest: fetchRequest as unknown as typeof fetch },
    )).toBeNull()

    expect(fetchRequest).not.toHaveBeenCalled()
  })

  it('returns null on 401 or banned users and propagates 5xx from internal cookie lookup', async () => {
    const internalRequestSigner: InternalRequestSigner = {
      signRequest: vi.fn(async () => ({
        token: 'signed-internal-jwt',
        jti: 'jti-1',
        headers: { [INTERNAL_AUTH_HEADER]: 'Bearer signed-internal-jwt' },
      })),
    }
    const unauthorizedFetch = vi.fn(async () => new Response(null, { status: 401 }))
    expect(await resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({ Cookie: 'better-auth.session_token=expired' }),
      { internalRequestSigner, fetchRequest: unauthorizedFetch as unknown as typeof fetch },
    )).toBeNull()

    const validFetch = vi.fn(async () => Response.json({
      userId: 'user-1',
      sessionId: 'cookie-session-1',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      expiresAt: '2026-06-08T00:00:00.000Z',
    }))
    expect(await resolveRequestAuth(
      createDb(createUser({ banned: true, banExpires: null })),
      mockEnv,
      new Headers({ Cookie: 'better-auth.session_token=banned' }),
      { internalRequestSigner, fetchRequest: validFetch as unknown as typeof fetch },
    )).toBeNull()

    const unavailableFetch = vi.fn(async () => new Response(null, { status: 503 }))
    await expect(resolveRequestAuth(
      createDb(createUser()),
      mockEnv,
      new Headers({ Cookie: 'better-auth.session_token=valid' }),
      { internalRequestSigner, fetchRequest: unavailableFetch as unknown as typeof fetch },
    )).rejects.toThrow('Internal cookie session lookup failed: 503')
  })

  it('omits internal accountType and metadata fields and rejects bot principals', async () => {
    mockValidJwt()
    const regularUser = {
      ...createUser(),
      accountType: 'user',
      metadata: { batchId: 'internal-only' },
    }
    const resolved = await resolveRequestAuth(
      createDb(regularUser),
      mockEnv,
      new Headers({ Authorization: 'Bearer valid-token' }),
    )

    expect(resolved?.user.id).toBe('user-1')
    expect(resolved?.user).not.toHaveProperty('accountType')
    expect(resolved?.user).not.toHaveProperty('metadata')

    mockValidJwt()
    const botUser = {
      ...createUser(),
      accountType: 'bot',
      metadata: { purpose: 'market' },
    }
    expect(await resolveRequestAuth(
      createDb(botUser),
      mockEnv,
      new Headers({ Authorization: 'Bearer valid-token' }),
    )).toBeNull()
  })
})
