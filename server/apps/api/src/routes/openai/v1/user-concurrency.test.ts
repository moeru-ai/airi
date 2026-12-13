import { describe, expect, it, vi } from 'vitest'

import { createUserConcurrencyGuard } from './user-concurrency'

function createFakeRedis() {
  const counts = new Map<string, number>()
  return {
    eval: vi.fn(async (script: string, _numKeys: number, key: string, maxArg?: number) => {
      const current = counts.get(key) ?? 0
      if (script.includes('INCR')) {
        if (current < Number(maxArg)) {
          counts.set(key, current + 1)
          return current + 1
        }
        return -1
      }
      if (current > 0) {
        counts.set(key, current - 1)
        return current - 1
      }
      return 0
    }),
  }
}

describe('per-user LLM concurrency guard', () => {
  it('enforces the per-user in-flight limit and releases slots idempotently', async () => {
    const redis = createFakeRedis()
    const guard = createUserConcurrencyGuard(redis as any, { maxConcurrent: 2, ttlSeconds: 60 })

    const release1 = await guard.acquire('user-a')
    const release2 = await guard.acquire('user-a')
    await expect(guard.acquire('user-a')).rejects.toMatchObject({
      statusCode: 429,
      errorCode: 'TOO_MANY_CONCURRENT_REQUESTS',
    })

    // Independent users do not block each other.
    const releaseOther = await guard.acquire('user-b')

    await release1()
    await release1() // idempotent second call must not over-decrement
    const release3 = await guard.acquire('user-a')
    await expect(guard.acquire('user-a')).rejects.toMatchObject({ statusCode: 429 })

    await release2()
    await release3()
    await releaseOther()
  })
})
