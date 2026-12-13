import type Redis from 'ioredis'

import { ApiError } from '@proj-airi/backend-shared/http'

import { userLlmInflightRedisKey } from '../../../utils/redis-keys'

const DEFAULT_MAX_CONCURRENT_GENERATIONS_PER_USER = 3
const DEFAULT_INFLIGHT_TTL_SECONDS = 180

const ACQUIRE_SCRIPT = `
local inflightKey = KEYS[1]
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

local current = tonumber(redis.call('GET', inflightKey) or '0')
if current < max then
  local next = redis.call('INCR', inflightKey)
  redis.call('EXPIRE', inflightKey, ttl)
  return next
end

return -1
`

const RELEASE_SCRIPT = `
local inflightKey = KEYS[1]
local current = tonumber(redis.call('GET', inflightKey) or '0')
if current > 0 then
  return redis.call('DECR', inflightKey)
end
return 0
`

export interface UserConcurrencyGuard {
  acquire: (userId: string) => Promise<() => Promise<void>>
}

/**
 * Multi-instance Redis guard limiting simultaneous in-flight LLM generations
 * per user so concurrent burst scripts cannot race past low Flux balances.
 */
export function createUserConcurrencyGuard(
  redis?: Redis | null,
  options?: { maxConcurrent?: number, ttlSeconds?: number },
): UserConcurrencyGuard {
  const maxConcurrent = options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_GENERATIONS_PER_USER
  const ttlSeconds = options?.ttlSeconds ?? DEFAULT_INFLIGHT_TTL_SECONDS

  return {
    async acquire(userId: string): Promise<() => Promise<void>> {
      if (!redis)
        return async () => {}

      const key = userLlmInflightRedisKey(userId)
      const result = await redis.eval(ACQUIRE_SCRIPT, 1, key, maxConcurrent, ttlSeconds) as number | string
      if (Number(result) < 0) {
        throw new ApiError(429, 'TOO_MANY_CONCURRENT_REQUESTS', 'Too many concurrent generation requests')
      }

      let released = false
      return async () => {
        if (released)
          return
        released = true
        try {
          await redis.eval(RELEASE_SCRIPT, 1, key)
        }
        catch {
          // Bounded by TTL self-healing if Redis briefly disconnects during stream teardown.
        }
      }
    },
  }
}
