import type { RedisSetNxClient } from './types'

import { useLogger } from '@guiiai/logg'
import { createErrorHandler, ok } from '@proj-airi/http-shared'
import { Hono } from 'hono'
import { importJWK, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'

import {
  createInternalAuthMiddleware,
  createInternalRequestSigner,
  createInternalRequestVerifier,
  createRedisReplayStore,
  generateInternalKeyPair,
  hashRequestBody,
  INTERNAL_AUTH_HEADER,
  INTERNAL_SCOPES,
  INTERNAL_SERVICES,
  INTERNAL_TOKEN_ALG,
  normalizeRequestTarget,
  parseInternalPrivateKey,
  parseInternalPublicJwks,
} from './index'

function createMemoryRedisSetNx(): RedisSetNxClient {
  const seen = new Set<string>()
  return {
    async set(key) {
      if (seen.has(key))
        return null
      seen.add(key)
      return 'OK'
    },
  }
}

describe('internal-auth-shared', () => {
  it('generates, serializes, and parses Ed25519 key pairs cleanly', async () => {
    const pair = await generateInternalKeyPair('auth-2026-12')

    const parsedPrivate = parseInternalPrivateKey(JSON.stringify(pair.privateJwk))
    const parsedPublicJwks = parseInternalPublicJwks(JSON.stringify(pair.publicJwks))

    expect(parsedPrivate.kid).toBe('auth-2026-12')
    expect(parsedPrivate.crv).toBe('Ed25519')
    expect(parsedPublicJwks.keys).toHaveLength(1)
    expect(parsedPublicJwks.keys[0]?.kid).toBe('auth-2026-12')
  })

  it('rejects private key material or duplicate kids in public JWKS', async () => {
    const pair = await generateInternalKeyPair('auth-dup')

    expect(() => parseInternalPublicJwks(JSON.stringify({ keys: [pair.privateJwk] }))).toThrow()
    expect(() => parseInternalPublicJwks(JSON.stringify({ keys: [pair.publicJwk, pair.publicJwk] }))).toThrow()
    expect(() => parseInternalPublicJwks('{not-json')).toThrow()
  })

  it('verifies a signed request in Hono middleware without consuming the JSON body', async () => {
    const pair = await generateInternalKeyPair('auth-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.AUTH,
      privateKey: pair.privateJwk,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
      replayStore: createRedisReplayStore(createMemoryRedisSetNx()),
    })

    const app = new Hono()
      .onError(createErrorHandler(useLogger('test')))
      .use(
        '/internal/auth/user-deletion/check',
        createInternalAuthMiddleware({
          verifier,
          requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
        }),
      )
      .post('/internal/auth/user-deletion/check', async (c) => {
        const body = await c.req.json<{ userId: string }>()
        return ok(c, { deletable: true, userId: body.userId })
      })

    const body = JSON.stringify({ userId: 'user-1' })
    const signed = await signer.signRequest({
      method: 'POST',
      url: 'https://api.internal/internal/auth/user-deletion/check',
      body,
      audience: INTERNAL_SERVICES.API,
      scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })

    const response = await app.request('https://api.internal/internal/auth/user-deletion/check', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signed.headers,
      },
      body,
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deletable: true, userId: 'user-1' })
  })

  it('supports zero-downtime key rotation across multiple public kids', async () => {
    const oldPair = await generateInternalKeyPair('auth-old')
    const newPair = await generateInternalKeyPair('auth-new')
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: [oldPair.publicJwk, newPair.publicJwk],
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const rawBody = new TextEncoder().encode(body)

    for (const pair of [oldPair, newPair]) {
      const signer = createInternalRequestSigner({
        issuer: INTERNAL_SERVICES.AUTH,
        privateKey: pair.privateJwk,
      })
      const signed = await signer.signRequest({
        method: 'POST',
        url: '/internal/auth/user-deletion/check',
        body,
        audience: INTERNAL_SERVICES.API,
        scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
      })
      const principal = await verifier.verifyRequest({
        headers: new Headers(signed.headers),
        method: 'POST',
        url: 'http://api:3000/internal/auth/user-deletion/check',
        rawBody,
        requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
      })
      expect(principal.kid).toBe(pair.privateJwk.kid)
      expect(principal.issuer).toBe(INTERNAL_SERVICES.AUTH)
    }
  })

  it('rejects tampered body, method, path, or query string with 401', async () => {
    const pair = await generateInternalKeyPair('auth-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.AUTH,
      privateKey: pair.privateJwk,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
    })

    const originalBody = JSON.stringify({ userId: 'user-1' })
    const signed = await signer.signRequest({
      method: 'POST',
      url: 'https://api.internal/internal/auth/user-deletion/check',
      body: originalBody,
      audience: INTERNAL_SERVICES.API,
      scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'https://api.internal/internal/auth/user-deletion/check',
      rawBody: new TextEncoder().encode(JSON.stringify({ userId: 'victim' })),
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'DELETE',
      url: 'https://api.internal/internal/auth/user-deletion/check',
      rawBody: new TextEncoder().encode(originalBody),
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'https://api.internal/internal/auth/user-deletion/check?extra=1',
      rawBody: new TextEncoder().encode(originalBody),
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects replayed tokens with 401 when replayStore is enabled', async () => {
    const pair = await generateInternalKeyPair('auth-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.AUTH,
      privateKey: pair.privateJwk,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
      replayStore: createRedisReplayStore(createMemoryRedisSetNx()),
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const rawBody = new TextEncoder().encode(body)
    const signed = await signer.signRequest({
      method: 'POST',
      url: '/internal/auth/user-deletion/check',
      body,
      audience: INTERNAL_SERVICES.API,
      scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })

    await verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://api:3000/internal/auth/user-deletion/check',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://api:3000/internal/auth/user-deletion/check',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects user OIDC-style JWTs without the internal media type', async () => {
    const pair = await generateInternalKeyPair('auth-1')
    const key = await importJWK(pair.privateJwk, INTERNAL_TOKEN_ALG)
    const now = Math.floor(Date.now() / 1000)
    const body = JSON.stringify({ userId: 'user-1' })

    const oidcLikeToken = await new SignJWT({
      scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
      htm: 'POST',
      htu: normalizeRequestTarget('/internal/auth/user-deletion/check'),
      bsh: hashRequestBody(body),
    })
      .setProtectedHeader({ alg: INTERNAL_TOKEN_ALG, typ: 'JWT', kid: pair.privateJwk.kid })
      .setIssuer(INTERNAL_SERVICES.AUTH)
      .setSubject(INTERNAL_SERVICES.AUTH)
      .setAudience(INTERNAL_SERVICES.API)
      .setIssuedAt(now)
      .setExpirationTime(now + 30)
      .setJti('oidc-jti-1')
      .sign(key)

    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
    })

    await expect(verifier.verifyRequest({
      headers: new Headers({ [INTERNAL_AUTH_HEADER]: `Bearer ${oidcLikeToken}` }),
      method: 'POST',
      url: 'http://api:3000/internal/auth/user-deletion/check',
      rawBody: new TextEncoder().encode(body),
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects insufficient scopes with 403 and fails closed with empty keys', async () => {
    const pair = await generateInternalKeyPair('auth-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.AUTH,
      privateKey: pair.privateJwk,
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const rawBody = new TextEncoder().encode(body)
    const signed = await signer.signRequest({
      method: 'POST',
      url: '/internal/auth/user-deletion/check',
      body,
      audience: INTERNAL_SERVICES.API,
      scope: 'internal:other:scope',
    })

    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://api:3000/internal/auth/user-deletion/check',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN' })

    const emptyVerifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [],
    })

    await expect(emptyVerifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://api:3000/internal/auth/user-deletion/check',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects tokens whose lifetime exceeds maxTokenLifetimeSeconds', async () => {
    const pair = await generateInternalKeyPair('auth-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.AUTH,
      privateKey: pair.privateJwk,
      ttlSeconds: 300,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.API,
      callers: [{
        issuer: INTERNAL_SERVICES.AUTH,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK],
      }],
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const signed = await signer.signRequest({
      method: 'POST',
      url: '/internal/auth/user-deletion/check',
      body,
      audience: INTERNAL_SERVICES.API,
      scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://api:3000/internal/auth/user-deletion/check',
      rawBody: new TextEncoder().encode(body),
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })
})
