import type { InternalPrivateJwk, InternalPublicJwk, InternalPublicJwks } from './types'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { exportJWK, generateKeyPair } from 'jose'
import { parse } from 'valibot'

import {
  INTERNAL_TOKEN_ALG,
  InternalPrivateJwkSchema,
  InternalPrivateKeyEnvSchema,
  InternalPublicJwkSchema,
  InternalPublicJwksEnvSchema,
} from './types'

/**
 * Parses and validates an Ed25519 private JWK JSON string.
 */
export function parseInternalPrivateKey(raw: string): InternalPrivateJwk {
  return parse(InternalPrivateKeyEnvSchema, raw)
}

/**
 * Parses and validates an Ed25519 public JWKS JSON string.
 */
export function parseInternalPublicJwks(raw: string): InternalPublicJwks {
  return parse(InternalPublicJwksEnvSchema, raw)
}

/**
 * Generates an Ed25519 signing key pair with the given `kid`.
 * Operators can serialize `privateJwk` into `INTERNAL_AUTH_PRIVATE_KEY`
 * and `publicJwks` into `INTERNAL_AUTH_PUBLIC_JWKS`.
 */
export async function generateInternalKeyPair(kid: string): Promise<{
  privateJwk: InternalPrivateJwk
  publicJwk: InternalPublicJwk
  publicJwks: InternalPublicJwks
}> {
  const { publicKey, privateKey } = await generateKeyPair(INTERNAL_TOKEN_ALG, {
    crv: 'Ed25519',
    extractable: true,
  })
  const rawPrivate = await exportJWK(privateKey)
  const rawPublic = await exportJWK(publicKey)

  const privateJwk = parse(InternalPrivateJwkSchema, {
    kty: rawPrivate.kty,
    crv: rawPrivate.crv,
    x: rawPrivate.x,
    d: rawPrivate.d,
    kid,
    use: 'sig',
    alg: INTERNAL_TOKEN_ALG,
  })
  const publicJwk = parse(InternalPublicJwkSchema, {
    kty: rawPublic.kty,
    crv: rawPublic.crv,
    x: rawPublic.x,
    kid,
    use: 'sig',
    alg: INTERNAL_TOKEN_ALG,
  })

  return {
    privateJwk,
    publicJwk,
    publicJwks: { keys: [publicJwk] },
  }
}

/**
 * Computes the base64url-encoded SHA-256 digest of raw HTTP request body bytes.
 */
export function hashRequestBody(body: string | Uint8Array | ArrayBuffer | null | undefined): string {
  const hash = createHash('sha256')
  if (typeof body === 'string') {
    hash.update(body, 'utf8')
  }
  else if (body instanceof Uint8Array) {
    hash.update(body)
  }
  else if (body instanceof ArrayBuffer) {
    hash.update(new Uint8Array(body))
  }
  return hash.digest('base64url')
}

/**
 * Normalizes a request URL to its bound target (`pathname` plus `search`).
 *
 * @example
 * normalizeRequestTarget('https://auth.internal/internal/auth/session?disableRefresh=true')
 * // => '/internal/auth/session?disableRefresh=true'
 */
export function normalizeRequestTarget(url: string | URL): string {
  const parsed = typeof url === 'string'
    ? new URL(url, 'http://internal.invalid')
    : url
  return `${parsed.pathname}${parsed.search}`
}

/**
 * Compares two base64url digests in constant time.
 */
export function constantTimeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length)
    return false

  let diff = 0
  for (let i = 0; i < leftBuf.length; i += 1)
    diff |= leftBuf[i]! ^ rightBuf[i]!
  return diff === 0
}
