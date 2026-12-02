import {
  createInternalRequestSigner,
  createInternalRequestVerifier,
  generateInternalKeyPair,
  INTERNAL_AUTH_HEADER,
  INTERNAL_SCOPES,
  INTERNAL_SERVICES,
} from '@proj-airi/internal-auth-shared'
import { describe, expect, it, vi } from 'vitest'

import { createResourceApi } from '../resource-api'

describe('resource API', () => {
  async function createSignedResourceApi(fetchRequest: typeof fetch) {
    const pair = await generateInternalKeyPair('auth-test-1')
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
    return {
      resourceApi: createResourceApi('https://resource.internal', signer, fetchRequest),
      verifier,
    }
  }

  it('signs deletion checks with a verifiable request-bound Ed25519 JWT', async () => {
    const fetchRequest = vi.fn<typeof fetch>(async () => Response.json({ deletable: true }))
    const { resourceApi, verifier } = await createSignedResourceApi(fetchRequest)

    await resourceApi.checkUserDeletion({ userId: 'user-1' })

    expect(fetchRequest).toHaveBeenCalledTimes(1)
    const [url, init] = fetchRequest.mock.calls[0]!
    expect(url.toString()).toBe('https://resource.internal/internal/auth/user-deletion/check')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBe('{"userId":"user-1"}')

    const headers = new Headers(init?.headers)
    expect(headers.get(INTERNAL_AUTH_HEADER)).toMatch(/^Bearer /)

    const principal = await verifier.verifyRequest({
      headers,
      method: 'POST',
      url: url.toString(),
      rawBody: new TextEncoder().encode(String(init?.body)),
      requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
    })
    expect(principal.issuer).toBe(INTERNAL_SERVICES.AUTH)
    expect(principal.audience).toBe(INTERNAL_SERVICES.API)
    expect(principal.scopes).toEqual([INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK])
  })

  it('refuses the deletion with a client-readable code while a subscription can still charge', async () => {
    const { resourceApi } = await createSignedResourceApi(
      vi.fn<typeof fetch>(async () => Response.json({ error: 'SUBSCRIPTION_ACTIVE' }, { status: 409 })),
    )

    await expect(resourceApi.checkUserDeletion({ userId: 'user-1' })).rejects.toMatchObject({
      statusCode: 409,
      body: { code: 'SUBSCRIPTION_ACTIVE' },
    })
  })

  it('fails the deletion check when the resource API cannot answer', async () => {
    const { resourceApi } = await createSignedResourceApi(
      vi.fn<typeof fetch>(async () => new Response(null, { status: 502 })),
    )

    await expect(resourceApi.checkUserDeletion({ userId: 'user-1' })).rejects.toMatchObject({ statusCode: 502 })
  })
})
