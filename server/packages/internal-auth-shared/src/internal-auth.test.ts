import type { RedisSetNxClient } from './types'

import { useLogger } from '@guiiai/logg'
import { createErrorHandler, ok } from '@proj-airi/http-shared'
import { Hono } from 'hono'
import { importJWK, SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'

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
    const pair = await generateInternalKeyPair('api-2026-12')

    const parsedPrivate = parseInternalPrivateKey(JSON.stringify(pair.privateJwk))
    const parsedPublicJwks = parseInternalPublicJwks(JSON.stringify(pair.publicJwks))

    expect(parsedPrivate.kid).toBe('api-2026-12')
    expect(parsedPrivate.crv).toBe('Ed25519')
    expect(parsedPublicJwks.keys).toHaveLength(1)
    expect(parsedPublicJwks.keys[0]?.kid).toBe('api-2026-12')
  })

  it('rejects private key material or duplicate kids in public JWKS', async () => {
    const pair = await generateInternalKeyPair('api-dup')

    expect(() => parseInternalPublicJwks(JSON.stringify({ keys: [pair.privateJwk] }))).toThrow()
    expect(() => parseInternalPublicJwks(JSON.stringify({ keys: [pair.publicJwk, pair.publicJwk] }))).toThrow()
    expect(() => parseInternalPublicJwks('{not-json')).toThrow()
  })

  it('verifies a signed request in Hono middleware without consuming the JSON body', async () => {
    const pair = await generateInternalKeyPair('api-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: pair.privateJwk,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
      replayStore: createRedisReplayStore(createMemoryRedisSetNx()),
    })

    const app = new Hono()
      .onError(createErrorHandler(useLogger('test')))
      .use(
        '/internal/auth/delete-account',
        createInternalAuthMiddleware({
          verifier,
          requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
        }),
      )
      .post('/internal/auth/delete-account', async (c) => {
        const body = await c.req.json<{ userId: string }>()
        return ok(c, { deleted: true, userId: body.userId })
      })

    const body = JSON.stringify({ userId: 'user-1' })
    const signed = await signer.signRequest({
      method: 'POST',
      url: 'https://auth.internal/internal/auth/delete-account',
      body,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })

    const response = await app.request('https://auth.internal/internal/auth/delete-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signed.headers,
      },
      body,
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deleted: true, userId: 'user-1' })
  })

  it('supports zero-downtime key rotation across multiple public kids', async () => {
    const oldPair = await generateInternalKeyPair('api-old')
    const newPair = await generateInternalKeyPair('api-new')
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: [oldPair.publicJwk, newPair.publicJwk],
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const rawBody = new TextEncoder().encode(body)

    for (const pair of [oldPair, newPair]) {
      const signer = createInternalRequestSigner({
        issuer: INTERNAL_SERVICES.API,
        privateKey: pair.privateJwk,
      })
      const signed = await signer.signRequest({
        method: 'POST',
        url: '/internal/auth/delete-account',
        body,
        audience: INTERNAL_SERVICES.AUTH,
        scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
      })
      const principal = await verifier.verifyRequest({
        headers: new Headers(signed.headers),
        method: 'POST',
        url: 'http://auth:3000/internal/auth/delete-account',
        rawBody,
        requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
      })
      expect(principal.kid).toBe(pair.privateJwk.kid)
      expect(principal.issuer).toBe(INTERNAL_SERVICES.API)
    }
  })

  it('rejects tampered body, method, path, or query string with 401', async () => {
    const pair = await generateInternalKeyPair('api-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: pair.privateJwk,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
    })

    const originalBody = JSON.stringify({ userId: 'user-1' })
    const signed = await signer.signRequest({
      method: 'POST',
      url: 'https://auth.internal/internal/auth/delete-account',
      body: originalBody,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'https://auth.internal/internal/auth/delete-account',
      rawBody: new TextEncoder().encode(JSON.stringify({ userId: 'victim' })),
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'DELETE',
      url: 'https://auth.internal/internal/auth/delete-account',
      rawBody: new TextEncoder().encode(originalBody),
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'https://auth.internal/internal/auth/delete-account?extra=1',
      rawBody: new TextEncoder().encode(originalBody),
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects replayed tokens with 401 by default and allows skipReplayCheck for idempotent reads', async () => {
    const pair = await generateInternalKeyPair('api-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: pair.privateJwk,
    })
    const consumeJti = vi.fn(createRedisReplayStore(createMemoryRedisSetNx()).consumeJti)
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE, INTERNAL_SCOPES.AUTH_SESSION_READ],
      }],
      replayStore: { consumeJti },
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const rawBody = new TextEncoder().encode(body)
    const signedDelete = await signer.signRequest({
      method: 'POST',
      url: '/internal/auth/delete-account',
      body,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })

    await verifier.verifyRequest({
      headers: new Headers(signedDelete.headers),
      method: 'POST',
      url: 'http://auth:3000/internal/auth/delete-account',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signedDelete.headers),
      method: 'POST',
      url: 'http://auth:3000/internal/auth/delete-account',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
    expect(consumeJti).toHaveBeenCalledTimes(2)

    const signedRead = await signer.signRequest({
      method: 'GET',
      url: '/internal/auth/session?disableRefresh=true',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })
    await verifier.verifyRequest({
      headers: new Headers(signedRead.headers),
      method: 'GET',
      url: 'http://auth:3000/internal/auth/session?disableRefresh=true',
      rawBody: new Uint8Array(),
      requiredScope: INTERNAL_SCOPES.AUTH_SESSION_READ,
      skipReplayCheck: true,
    })
    await verifier.verifyRequest({
      headers: new Headers(signedRead.headers),
      method: 'GET',
      url: 'http://auth:3000/internal/auth/session?disableRefresh=true',
      rawBody: new Uint8Array(),
      requiredScope: INTERNAL_SCOPES.AUTH_SESSION_READ,
      skipReplayCheck: true,
    })
    expect(consumeJti).toHaveBeenCalledTimes(2)
  })

  it('rejects user OIDC-style JWTs without the internal media type', async () => {
    const pair = await generateInternalKeyPair('api-1')
    const key = await importJWK(pair.privateJwk, INTERNAL_TOKEN_ALG)
    const now = Math.floor(Date.now() / 1000)
    const body = JSON.stringify({ userId: 'user-1' })

    const oidcLikeToken = await new SignJWT({
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
      htm: 'POST',
      htu: normalizeRequestTarget('/internal/auth/delete-account'),
      bsh: hashRequestBody(body),
    })
      .setProtectedHeader({ alg: INTERNAL_TOKEN_ALG, typ: 'JWT', kid: pair.privateJwk.kid })
      .setIssuer(INTERNAL_SERVICES.API)
      .setSubject(INTERNAL_SERVICES.API)
      .setAudience(INTERNAL_SERVICES.AUTH)
      .setIssuedAt(now)
      .setExpirationTime(now + 30)
      .setJti('oidc-jti-1')
      .sign(key)

    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
    })

    await expect(verifier.verifyRequest({
      headers: new Headers({ [INTERNAL_AUTH_HEADER]: `Bearer ${oidcLikeToken}` }),
      method: 'POST',
      url: 'http://auth:3000/internal/auth/delete-account',
      rawBody: new TextEncoder().encode(body),
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects insufficient scopes with 403 and fails closed with empty keys', async () => {
    const pair = await generateInternalKeyPair('api-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: pair.privateJwk,
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const rawBody = new TextEncoder().encode(body)
    const signed = await signer.signRequest({
      method: 'POST',
      url: '/internal/auth/delete-account',
      body,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })

    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_SESSION_READ, INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://auth:3000/internal/auth/delete-account',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN' })

    const emptyVerifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [],
    })

    await expect(emptyVerifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://auth:3000/internal/auth/delete-account',
      rawBody,
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })

  it('rejects tokens whose lifetime exceeds maxTokenLifetimeSeconds', async () => {
    const pair = await generateInternalKeyPair('api-1')
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: pair.privateJwk,
      ttlSeconds: 300,
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: pair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
    })

    const body = JSON.stringify({ userId: 'user-1' })
    const signed = await signer.signRequest({
      method: 'POST',
      url: '/internal/auth/delete-account',
      body,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })

    await expect(verifier.verifyRequest({
      headers: new Headers(signed.headers),
      method: 'POST',
      url: 'http://auth:3000/internal/auth/delete-account',
      rawBody: new TextEncoder().encode(body),
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })).rejects.toMatchObject({ statusCode: 401, errorCode: 'UNAUTHORIZED' })
  })
})
