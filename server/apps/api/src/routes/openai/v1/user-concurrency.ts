import type Redis from 'ioredis'

import { ApiError } from '@proj-airi/backend-shared/http'

import { nanoid } from '../../../utils/id'
import { userLlmInflightRedisKey } from '../../../utils/redis-keys'

const DEFAULT_MAX_CONCURRENT_GENERATIONS_PER_USER = 3
const DEFAULT_INFLIGHT_TTL_SECONDS = 180

const ACQUIRE_LEASE_SCRIPT = `
local inflightKey = KEYS[1]
local max = tonumber(ARGV[1])
local nowMs = tonumber(ARGV[2])
local expiresAtMs = tonumber(ARGV[3])
local leaseId = ARGV[4]
local keyTtlMs = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', inflightKey, '-inf', nowMs)
local current = redis.call('ZCARD', inflightKey)
if current < max then
  redis.call('ZADD', inflightKey, expiresAtMs, leaseId)
  redis.call('PEXPIRE', inflightKey, keyTtlMs)
  return current + 1
end

return -1
`

const RENEW_LEASE_SCRIPT = `
local inflightKey = KEYS[1]
local expiresAtMs = tonumber(ARGV[1])
local leaseId = ARGV[2]
local keyTtlMs = tonumber(ARGV[3])

if redis.call('ZSCORE', inflightKey, leaseId) then
  redis.call('ZADD', inflightKey, expiresAtMs, leaseId)
  redis.call('PEXPIRE', inflightKey, keyTtlMs)
  return 1
end

return 0
`

const RELEASE_LEASE_SCRIPT = `
local inflightKey = KEYS[1]
local leaseId = ARGV[1]

return redis.call('ZREM', inflightKey, leaseId)
`

export interface UserConcurrencyGuard {
  acquire: (userId: string) => Promise<() => Promise<void>>
}

/**
 * Multi-instance Redis ZSET lease guard limiting simultaneous in-flight LLM
 * generations per user with request-owned leases and automatic renewal.
 */
export function createUserConcurrencyGuard(
  redis?: Redis | null,
  options?: { maxConcurrent?: number, ttlSeconds?: number, renewIntervalMs?: number, now?: () => number, onRejected?: (userId: string) => void },
): UserConcurrencyGuard {
  const maxConcurrent = options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_GENERATIONS_PER_USER
  const ttlMs = Math.max(1_000, (options?.ttlSeconds ?? DEFAULT_INFLIGHT_TTL_SECONDS) * 1_000)
  const renewIntervalMs = options?.renewIntervalMs ?? Math.max(1_000, Math.floor(ttlMs / 3))
  const now = options?.now ?? (() => Date.now())

  return {
    async acquire(userId: string): Promise<() => Promise<void>> {
      if (!redis)
        return async () => {}

      const key = userLlmInflightRedisKey(userId)
      const leaseId = nanoid()
      const nowMs = now()
      const result = await redis.eval(ACQUIRE_LEASE_SCRIPT, 1, key, maxConcurrent, nowMs, nowMs + ttlMs, leaseId, ttlMs) as number | string
      if (Number(result) < 0) {
        options?.onRejected?.(userId)
        throw new ApiError(429, 'TOO_MANY_CONCURRENT_REQUESTS', 'Too many concurrent generation requests')
      }

      let released = false
      const renewTimer = setInterval(() => {
        if (released)
          return
        const renewedAt = now()
        void Promise.resolve(redis.eval(RENEW_LEASE_SCRIPT, 1, key, renewedAt + ttlMs, leaseId, ttlMs)).catch(() => {
          // Best-effort heartbeat; release() cleans up and TTL bounds orphaned leases.
        })
      }, renewIntervalMs)
      renewTimer.unref?.()

      return async () => {
        if (released)
          return
        released = true
        clearInterval(renewTimer)
        try {
          await redis.eval(RELEASE_LEASE_SCRIPT, 1, key, leaseId)
        }
        catch {
          // Bounded by lease expiration if Redis briefly disconnects during teardown.
        }
      }
    },
  }
}
