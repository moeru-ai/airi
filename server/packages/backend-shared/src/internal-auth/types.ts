import type { InferOutput } from 'valibot'

import { array, check, integer, literal, minLength, minValue, nonEmpty, number, object, optional, pipe, strictObject, string, transform } from 'valibot'

/** Header used for service-to-service credentials so user Authorization stays isolated. */
export const INTERNAL_AUTH_HEADER = 'x-internal-authorization'

/** Only Ed25519 keys are accepted for internal service signing. */
export const INTERNAL_TOKEN_ALG = 'EdDSA'

/** Explicit RFC 8725 media type to prevent user OIDC token confusion. */
export const INTERNAL_TOKEN_TYP = 'airi-internal+jwt'

export const DEFAULT_INTERNAL_TOKEN_TTL_SECONDS = 30
export const MAX_INTERNAL_TOKEN_TTL_SECONDS = 60
export const INTERNAL_TOKEN_CLOCK_TOLERANCE_SECONDS = 5

export const INTERNAL_SERVICES = {
  AUTH: 'service:airi-auth',
  API: 'service:airi-api',
} as const

export const INTERNAL_SCOPES = {
  AUTH_SESSION_READ: 'internal:auth:session:read',
  AUTH_ACCOUNT_DELETE: 'internal:auth:account:delete',
} as const

/** Public Ed25519 JWK. `strictObject` rejects private `d` parameters in verifier configs. */
export const InternalPublicJwkSchema = strictObject({
  kty: literal('OKP'),
  crv: literal('Ed25519'),
  kid: pipe(string(), nonEmpty('Internal JWK kid is required')),
  x: pipe(string(), nonEmpty('Internal JWK x is required')),
  use: optional(literal('sig')),
  alg: optional(literal(INTERNAL_TOKEN_ALG)),
})

export type InternalPublicJwk = InferOutput<typeof InternalPublicJwkSchema>

/** Private Ed25519 JWK used by a calling service to sign requests. */
export const InternalPrivateJwkSchema = strictObject({
  kty: literal('OKP'),
  crv: literal('Ed25519'),
  kid: pipe(string(), nonEmpty('Internal JWK kid is required')),
  x: pipe(string(), nonEmpty('Internal JWK x is required')),
  d: pipe(string(), nonEmpty('Internal JWK d is required')),
  use: optional(literal('sig')),
  alg: optional(literal(INTERNAL_TOKEN_ALG)),
})

export type InternalPrivateJwk = InferOutput<typeof InternalPrivateJwkSchema>

/** JWKS set trusted by a receiving service. Multiple keys support zero-downtime rotation. */
export const InternalPublicJwksSchema = object({
  keys: pipe(
    array(InternalPublicJwkSchema),
    minLength(1, 'INTERNAL_AUTH_PUBLIC_JWKS must contain at least one key'),
    check(
      keys => new Set(keys.map(key => key.kid)).size === keys.length,
      'INTERNAL_AUTH_PUBLIC_JWKS key IDs must be unique',
    ),
  ),
})

export type InternalPublicJwks = InferOutput<typeof InternalPublicJwksSchema>

function parseJsonString(raw: string): unknown {
  try {
    return JSON.parse(raw)
  }
  catch {
    return null
  }
}

/** Valibot schema for parsing `INTERNAL_AUTH_PRIVATE_KEY` from an environment variable. */
export const InternalPrivateKeyEnvSchema = pipe(
  string(),
  nonEmpty('INTERNAL_AUTH_PRIVATE_KEY is required'),
  transform(parseJsonString),
  InternalPrivateJwkSchema,
)

/** Valibot schema for parsing `INTERNAL_AUTH_PUBLIC_JWKS` from an environment variable. */
export const InternalPublicJwksEnvSchema = pipe(
  string(),
  nonEmpty('INTERNAL_AUTH_PUBLIC_JWKS is required'),
  transform(parseJsonString),
  InternalPublicJwksSchema,
)

/** Runtime-validated JWT claims for an internal request credential. */
export const InternalAuthClaimsSchema = object({
  iss: pipe(string(), nonEmpty()),
  sub: pipe(string(), nonEmpty()),
  aud: pipe(string(), nonEmpty()),
  iat: pipe(number(), integer(), minValue(0)),
  exp: pipe(number(), integer(), minValue(0)),
  jti: pipe(string(), nonEmpty()),
  scope: pipe(string(), nonEmpty()),
  htm: pipe(string(), nonEmpty()),
  htu: pipe(string(), nonEmpty()),
  bsh: pipe(string(), nonEmpty()),
})

export type InternalAuthClaims = InferOutput<typeof InternalAuthClaimsSchema>

/** Caller policy associating one trusted service issuer with its public keys and allowed scopes. */
export interface InternalCallerPolicy {
  /** Canonical caller identity, for example `service:airi-auth`. */
  issuer: string
  /** Public Ed25519 keys accepted for this caller. */
  publicKeys: readonly InternalPublicJwk[]
  /** Maximum set of scopes this caller can request. */
  allowedScopes: readonly string[]
}

/** Verified internal caller identity extracted from a valid request credential. */
export interface InternalAuthPrincipal {
  issuer: string
  subject: string
  audience: string
  scopes: readonly string[]
  jti: string
  kid: string
}

/** Single-use `jti` store for replay protection. Returns `true` only on the first observation. */
export interface InternalReplayStore {
  consumeJti: (jti: string, ttlSeconds: number) => Promise<boolean>
}

/** Minimal Redis client contract for atomic `SET ... EX ... NX` replay protection. */
export interface RedisSetNxClient {
  set: (key: string, value: string, expiryMode: 'EX', ttlSeconds: number, condition: 'NX') => Promise<string | null>
}
