import type { InternalRequestSigner } from '@proj-airi/internal-auth-shared'

import { createBadGatewayError } from '@proj-airi/http-shared'
import { INTERNAL_SCOPES, INTERNAL_SERVICES } from '@proj-airi/internal-auth-shared'
import { APIError } from 'better-auth/api'

/**
 * Synchronous business pre-check owned by the resource API that Auth calls before deleting an account.
 * Every request is signed with a short-lived Ed25519 request-bound S2S JWT over the private service URL.
 */
export interface ResourceApi {
  /**
   * Rejects when the resource API refuses the account deletion. It changes nothing.
   * A subscription that can still charge rejects with the Better Auth error `SUBSCRIPTION_ACTIVE`,
   * which the client shows. A deleted user cannot manage a subscription.
   */
  checkUserDeletion: (input: { userId: string }) => Promise<void>
}

/** Creates the signed private HTTP boundary from Auth to the resource API. */
export function createResourceApi(
  resourceServerUrl: string,
  signer: InternalRequestSigner,
  fetchRequest: typeof fetch = fetch,
): ResourceApi {
  return {
    async checkUserDeletion(input) {
      const url = new URL('/internal/auth/user-deletion/check', resourceServerUrl)
      const body = JSON.stringify(input)
      const signed = await signer.signRequest({
        method: 'POST',
        url,
        body,
        audience: INTERNAL_SERVICES.API,
        scope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
      })

      const response = await fetchRequest(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...signed.headers,
        },
        body,
      })

      if (response.status === 409) {
        throw new APIError('CONFLICT', {
          code: 'SUBSCRIPTION_ACTIVE',
          message: 'Your subscription is still active. Cancel it first, then delete your account.',
        })
      }

      if (!response.ok) {
        throw createBadGatewayError('Account deletion check failed', {
          statusCode: response.status,
        })
      }
    },
  }
}
