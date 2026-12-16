import type { InternalPrivateJwk } from './types'

import { randomUUID } from 'node:crypto'

import { importJWK, SignJWT } from 'jose'

import { hashRequestBody, normalizeRequestTarget } from './keys'
import {
  DEFAULT_INTERNAL_TOKEN_TTL_SECONDS,
  INTERNAL_AUTH_HEADER,
  INTERNAL_TOKEN_ALG,
  INTERNAL_TOKEN_TYP,
} from './types'

export interface InternalRequestSignerConfig {
  /** Canonical caller service identity written to `iss` and `sub`. */
  issuer: string
  /** Ed25519 private JWK with its active `kid`. */
  privateKey: InternalPrivateJwk
  /**
   * Token lifetime in seconds.
   * @default 30
   */
  ttlSeconds?: number
}

export interface SignInternalRequestInput {
  method: string
  url: string | URL
  body?: string | Uint8Array | ArrayBuffer | null
  audience: string
  scope: string
}

export interface SignedInternalRequest {
  token: string
  headers: Record<string, string>
}

export interface InternalRequestSigner {
  signRequest: (input: SignInternalRequestInput) => Promise<SignedInternalRequest>
}

/**
 * Creates a signer that issues short-lived, request-bound Ed25519 JWTs for internal calls.
 * Each request receives a fresh `jti` and binds HTTP method, target path, and raw body SHA-256.
 */
export function createInternalRequestSigner(config: InternalRequestSignerConfig): InternalRequestSigner {
  const ttlSeconds = config.ttlSeconds ?? DEFAULT_INTERNAL_TOKEN_TTL_SECONDS
  let importedKeyPromise: ReturnType<typeof importJWK> | null = null

  function getSigningKey() {
    if (!importedKeyPromise)
      importedKeyPromise = importJWK(config.privateKey, INTERNAL_TOKEN_ALG)
    return importedKeyPromise
  }

  return {
    async signRequest(input) {
      const signingKey = await getSigningKey()
      const nowSeconds = Math.floor(Date.now() / 1000)
      const htm = input.method.toUpperCase()
      const htu = normalizeRequestTarget(input.url)
      const bsh = hashRequestBody(input.body)

      const token = await new SignJWT({
        scope: input.scope,
        htm,
        htu,
        bsh,
      })
        .setProtectedHeader({
          alg: INTERNAL_TOKEN_ALG,
          typ: INTERNAL_TOKEN_TYP,
          kid: config.privateKey.kid,
        })
        .setIssuer(config.issuer)
        .setSubject(config.issuer)
        .setAudience(input.audience)
        .setIssuedAt(nowSeconds)
        .setExpirationTime(nowSeconds + ttlSeconds)
        .setJti(randomUUID())
        .sign(signingKey)

      return {
        token,
        headers: {
          [INTERNAL_AUTH_HEADER]: `Bearer ${token}`,
        },
      }
    },
  }
}
