import { useLogger } from '@guiiai/logg'
import { createErrorHandler } from '@proj-airi/http-shared'
import {
  createInternalRequestSigner,
  createInternalRequestVerifier,
  createRedisReplayStore,
  generateInternalKeyPair,
  INTERNAL_SCOPES,
  INTERNAL_SERVICES,
} from '@proj-airi/internal-auth-shared'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

import { createTestRedis } from '../libs/tests/redis'
import { createInternalAuthRoutes } from './internal-auth'

describe('internal auth routes', () => {
  async function createSignedTestApp(renewing: boolean) {
    const pair = await generateInternalKeyPair('auth-test-1')
    const redis = createTestRedis()
    const revenuecatSubscriber = { hasRenewingSubscription: vi.fn(async () => renewing) }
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
      replayStore: createRedisReplayStore(redis),
    })

    const app = new Hono()
      .onError(createErrorHandler(useLogger('test')))
      .route('/internal/auth', createInternalAuthRoutes({
        internalAuthVerifier: verifier,
        revenuecatSubscriber,
      }))

    async function signedCheck(body: string, url = 'http://api.internal/internal/auth/user-deletion/check') {
      const signed = await signer.signRequest({
        method: 'POST',
        url,
        body,
        audience: INTERNAL_SERVICES.API,
        scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
      })
      return {
        signed,
        send: () => app.request(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...signed.headers,
          },
          body,
        }),
      }
    }

    return { app, revenuecatSubscriber, signedCheck }
  }

  it('rejects unauthenticated requests to /user-deletion/check with 401', async () => {
    const { app, revenuecatSubscriber } = await createSignedTestApp(false)

    const response = await app.request('http://api.internal/internal/auth/user-deletion/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'user-1' }),
    })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'UNAUTHORIZED', message: 'Unauthorized' })
    expect(revenuecatSubscriber.hasRenewingSubscription).not.toHaveBeenCalled()
  })

  it('accepts a signed check for a user without a renewing subscription', async () => {
    const { revenuecatSubscriber, signedCheck } = await createSignedTestApp(false)
    const { send } = await signedCheck(JSON.stringify({ userId: 'user-1' }))

    const response = await send()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deletable: true })
    expect(revenuecatSubscriber.hasRenewingSubscription).toHaveBeenCalledWith('user-1')
  })

  it('refuses with 409 while a subscription can still charge', async () => {
    const { signedCheck } = await createSignedTestApp(true)
    const { send } = await signedCheck(JSON.stringify({ userId: 'user-1' }))

    const response = await send()

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'SUBSCRIPTION_ACTIVE' })
  })

  it('rejects an invalid body on a signed request with 400', async () => {
    const { revenuecatSubscriber, signedCheck } = await createSignedTestApp(false)
    const { send } = await signedCheck('{}')

    const response = await send()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'BAD_REQUEST', message: 'Invalid user deletion check' })
    expect(revenuecatSubscriber.hasRenewingSubscription).not.toHaveBeenCalled()
  })

  it('rejects replayed signed requests with 401', async () => {
    const { signedCheck } = await createSignedTestApp(false)
    const { send } = await signedCheck(JSON.stringify({ userId: 'user-1' }))

    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(401)
  })

  it('does not expose removed /user-deletion or /events routes', async () => {
    const { app } = await createSignedTestApp(false)

    expect((await app.request('http://api.internal/internal/auth/user-deletion', { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await app.request('http://api.internal/internal/auth/events', { method: 'POST', body: '{}' })).status).toBe(404)
  })
})
