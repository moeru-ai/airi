import type {
  InternalAuthPrincipal,
  InternalCallerPolicy,
  InternalPublicJwk,
  InternalReplayStore,
  RedisSetNxClient,
} from './types'

import { useLogger } from '@guiiai/logg'
import { createForbiddenError, createUnauthorizedError } from '@proj-airi/http-shared'
import { decodeProtectedHeader, importJWK, jwtVerify } from 'jose'
import { safeParse } from 'valibot'

import { constantTimeEqual, hashRequestBody, normalizeRequestTarget } from './keys'
import {
  INTERNAL_AUTH_HEADER,
  INTERNAL_TOKEN_ALG,
  INTERNAL_TOKEN_CLOCK_TOLERANCE_SECONDS,
  INTERNAL_TOKEN_TYP,
  InternalAuthClaimsSchema,
  MAX_INTERNAL_TOKEN_TTL_SECONDS,
} from './types'

const logger = useLogger('internal-auth')

export interface InternalRequestVerifierConfig {
  /** Target service identity that must match token `aud`. */
  audience: string
  /** Trusted callers, their public keys, and their allowed scopes. */
  callers: readonly InternalCallerPolicy[]
  /** Optional single-use `jti` store for replay protection. */
  replayStore?: InternalReplayStore
  /**
   * Maximum accepted `exp - iat` duration in seconds.
   * @default 60
   */
  maxTokenLifetimeSeconds?: number
  /**
   * Allowed clock skew in seconds.
   * @default 5
   */
  clockToleranceSeconds?: number
}

export interface VerifyInternalRequestInput {
  headers: Headers
  method: string
  url: string | URL
  rawBody: Uint8Array
  requiredScope: string
  /**
   * Skips the single-use `jti` replay store check for high-frequency idempotent
   * reads while keeping Ed25519 signature, short TTL, request binding, and scope checks.
   * @default false
   */
  skipReplayCheck?: boolean
}

export interface InternalRequestVerifier {
  verifyRequest: (input: VerifyInternalRequestInput) => Promise<InternalAuthPrincipal>
}

interface IndexedCallerKey {
  issuer: string
  allowedScopes: ReadonlySet<string>
  jwk: InternalPublicJwk
  importedKey?: ReturnType<typeof importJWK>
}

function readInternalBearerToken(headers: Headers): string | null {
  const header = headers.get(INTERNAL_AUTH_HEADER)
  if (!header?.startsWith('Bearer '))
    return null

  const token = header.slice(7).trim()
  return token.length > 0 ? token : null
}

/**
 * Creates a Redis-backed single-use `jti` store using `SET <key> 1 EX <ttl> NX`.
 */
export function createRedisReplayStore(
  redis: RedisSetNxClient,
  keyPrefix = 'internal:jti:',
): InternalReplayStore {
  return {
    async consumeJti(jti, ttlSeconds) {
      const normalizedTtl = Math.max(1, Math.ceil(ttlSeconds))
      const result = await redis.set(`${keyPrefix}${jti}`, '1', 'EX', normalizedTtl, 'NX')
      return result === 'OK'
    },
  }
}

/**
 * Creates a fail-closed verifier for internal service-to-service HTTP requests.
 * Rejects missing credentials, invalid signatures, non-internal token types,
 * tampered method/target/body values, missing scopes, and replayed `jti` claims.
 */
export function createInternalRequestVerifier(config: InternalRequestVerifierConfig): InternalRequestVerifier {
  const maxTokenLifetimeSeconds = config.maxTokenLifetimeSeconds ?? MAX_INTERNAL_TOKEN_TTL_SECONDS
  const clockToleranceSeconds = config.clockToleranceSeconds ?? INTERNAL_TOKEN_CLOCK_TOLERANCE_SECONDS

  // Index public keys by `kid` so key lookup stays O(1) and supports multi-key rotation.
  const keysByKid = new Map<string, IndexedCallerKey[]>()
  for (const caller of config.callers) {
    const allowedScopes = new Set(caller.allowedScopes)
    for (const jwk of caller.publicKeys) {
      const list = keysByKid.get(jwk.kid) ?? []
      list.push({ issuer: caller.issuer, allowedScopes, jwk })
      keysByKid.set(jwk.kid, list)
    }
  }

  function getImportedKey(entry: IndexedCallerKey) {
    if (!entry.importedKey)
      entry.importedKey = importJWK(entry.jwk, INTERNAL_TOKEN_ALG)
    return entry.importedKey
  }

  return {
    async verifyRequest(input) {
      if (keysByKid.size === 0) {
        logger.warn('Internal auth rejected request because no trusted public keys are configured')
        throw createUnauthorizedError('Unauthorized')
      }

      const token = readInternalBearerToken(input.headers)
      if (!token)
        throw createUnauthorizedError('Unauthorized')

      let protectedHeader: ReturnType<typeof decodeProtectedHeader>
      try {
        protectedHeader = decodeProtectedHeader(token)
      }
      catch {
        throw createUnauthorizedError('Unauthorized')
      }

      if (
        protectedHeader.alg !== INTERNAL_TOKEN_ALG
        || protectedHeader.typ !== INTERNAL_TOKEN_TYP
        || typeof protectedHeader.kid !== 'string'
        || protectedHeader.kid.length === 0
      ) {
        throw createUnauthorizedError('Unauthorized')
      }

      const candidates = keysByKid.get(protectedHeader.kid)
      if (!candidates || candidates.length === 0)
        throw createUnauthorizedError('Unauthorized')

      let matchedEntry: IndexedCallerKey | null = null
      let verifiedPayload: unknown = null
      for (const candidate of candidates) {
        try {
          const publicKey = await getImportedKey(candidate)
          const verified = await jwtVerify(token, publicKey, {
            algorithms: [INTERNAL_TOKEN_ALG],
            typ: INTERNAL_TOKEN_TYP,
            issuer: candidate.issuer,
            audience: config.audience,
            clockTolerance: clockToleranceSeconds,
          })
          matchedEntry = candidate
          verifiedPayload = verified.payload
          break
        }
        catch {
          // Try next candidate only when multiple callers share a `kid`.
        }
      }

      if (!matchedEntry || !verifiedPayload)
        throw createUnauthorizedError('Unauthorized')

      const parsedClaims = safeParse(InternalAuthClaimsSchema, verifiedPayload)
      if (!parsedClaims.success)
        throw createUnauthorizedError('Unauthorized')

      const claims = parsedClaims.output
      if (claims.sub !== claims.iss)
        throw createUnauthorizedError('Unauthorized')

      const lifetimeSeconds = claims.exp - claims.iat
      if (lifetimeSeconds <= 0 || lifetimeSeconds > maxTokenLifetimeSeconds)
        throw createUnauthorizedError('Unauthorized')

      const expectedMethod = input.method.toUpperCase()
      const expectedTarget = normalizeRequestTarget(input.url)
      const expectedBodyHash = hashRequestBody(input.rawBody)

      if (
        claims.htm !== expectedMethod
        || claims.htu !== expectedTarget
        || !constantTimeEqual(claims.bsh, expectedBodyHash)
      ) {
        logger.withFields({ issuer: claims.iss, kid: protectedHeader.kid }).warn('Internal auth request binding mismatch')
        throw createUnauthorizedError('Unauthorized')
      }

      const tokenScopes = claims.scope.split(/\s+/).filter(Boolean)
      const tokenScopeSet = new Set(tokenScopes)
      const everyTokenScopeAllowed = tokenScopes.every(scope => matchedEntry.allowedScopes.has(scope))
      if (
        !everyTokenScopeAllowed
        || !matchedEntry.allowedScopes.has(input.requiredScope)
        || !tokenScopeSet.has(input.requiredScope)
      ) {
        logger.withFields({ issuer: claims.iss, requiredScope: input.requiredScope }).warn('Internal auth insufficient scope')
        throw createForbiddenError('Forbidden')
      }

      if (config.replayStore && !input.skipReplayCheck) {
        const nowSeconds = Math.floor(Date.now() / 1000)
        const remainingTtl = Math.max(1, claims.exp - nowSeconds + clockToleranceSeconds)
        const accepted = await config.replayStore.consumeJti(claims.jti, remainingTtl)
        if (!accepted) {
          logger.withFields({ issuer: claims.iss, jti: claims.jti }).warn('Internal auth rejected replayed token')
          throw createUnauthorizedError('Unauthorized')
        }
      }

      return {
        issuer: claims.iss,
        subject: claims.sub,
        audience: claims.aud,
        scopes: tokenScopes,
        jti: claims.jti,
        kid: protectedHeader.kid,
      }
    },
  }
}
