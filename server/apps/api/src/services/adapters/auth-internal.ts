import type { InternalRequestSigner } from '@proj-airi/backend-shared/internal-auth'

import { useLogger } from '@guiiai/logg'
import {
  ApiError,
  createBadGatewayError,
  createForbiddenError,
  createUnauthorizedError,
} from '@proj-airi/backend-shared/http'
import { INTERNAL_SCOPES, INTERNAL_SERVICES } from '@proj-airi/backend-shared/internal-auth'
import { literal, object, optional, safeParse, string } from 'valibot'

const AUTH_INTERNAL_DELETE_TIMEOUT_MS = 15_000
const FORWARDED_USER_HEADERS = ['authorization', 'cookie', 'origin', 'referer', 'sec-fetch-site'] as const

const AuthDeleteSuccessSchema = object({
  success: literal(true),
  message: optional(string()),
})

const AuthErrorResponseSchema = object({
  error: optional(string()),
  message: optional(string()),
})

const logger = useLogger('auth-internal-client')

export interface DeleteAccountOnAuthInput {
  userId: string
  headers: Headers
}

export interface DeleteAccountOnAuthResult {
  setCookies: string[]
}

export interface AuthInternalClient {
  deleteAccount: (input: DeleteAccountOnAuthInput) => Promise<DeleteAccountOnAuthResult>
}

function buildForwardedHeaders(incoming: Headers, signedHeaders: Record<string, string>): Headers {
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const name of FORWARDED_USER_HEADERS) {
    const value = incoming.get(name)
    if (value)
      headers.set(name, value)
  }
  for (const [name, value] of Object.entries(signedHeaders))
    headers.set(name, value)
  return headers
}

/**
 * Creates a zero-trust client for private `API -> Auth` internal endpoints.
 * Every outbound request is signed with a short-lived request-bound Ed25519 JWT.
 */
export function createAuthInternalClient(
  baseUrl: string,
  signer: InternalRequestSigner,
  fetchRequest: typeof fetch = fetch,
): AuthInternalClient {
  return {
    async deleteAccount(input) {
      const url = new URL('/internal/auth/delete-account', baseUrl)
      const body = JSON.stringify({ userId: input.userId })
      const signed = await signer.signRequest({
        method: 'POST',
        url,
        body,
        audience: INTERNAL_SERVICES.AUTH,
        scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
      })

      let response: Response
      try {
        response = await fetchRequest(url, {
          method: 'POST',
          headers: buildForwardedHeaders(input.headers, signed.headers),
          body,
          signal: AbortSignal.timeout(AUTH_INTERNAL_DELETE_TIMEOUT_MS),
        })
      }
      catch (error) {
        logger.withError(error).warn('Failed to reach Auth internal account deletion endpoint')
        throw createBadGatewayError('Account deletion failed')
      }

      const rawBody: unknown = await response.json().catch(() => null)
      if (response.ok) {
        const parsedSuccess = safeParse(AuthDeleteSuccessSchema, rawBody)
        if (!parsedSuccess.success) {
          logger.warn('Auth internal account deletion returned an invalid success payload')
          throw createBadGatewayError('Account deletion failed')
        }
        return {
          setCookies: response.headers.getSetCookie(),
        }
      }

      const parsedError = safeParse(AuthErrorResponseSchema, rawBody)
      if (!parsedError.success) {
        logger.withFields({ status: response.status }).warn('Auth internal account deletion returned an invalid error payload')
        throw createBadGatewayError('Account deletion failed')
      }

      const payload = parsedError.output
      if (response.status === 401)
        throw createUnauthorizedError(payload.message ?? 'Active session is required')

      if (response.status === 403) {
        if (payload.error === 'SESSION_NOT_FRESH') {
          throw new ApiError(403, 'SESSION_NOT_FRESH', payload.message ?? 'Sign in again before deleting your account.')
        }
        throw createForbiddenError(payload.message ?? 'Forbidden')
      }

      logger.withFields({ status: response.status, errorCode: payload.error ?? null }).warn('Auth internal account deletion returned an unexpected error')
      throw createBadGatewayError('Account deletion failed')
    },
  }
}
