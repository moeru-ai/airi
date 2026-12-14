import { describe, expect, it, vi } from 'vitest'

import { createUserConcurrencyGuard } from './user-concurrency'

function createFakeRedis() {
  const zsets = new Map<string, Map<string, number>>()
  return {
    zsets,
    eval: vi.fn(async (script: string, _numKeys: number, key: string, ...args: Array<number | string>) => {
      let zset = zsets.get(key)
      if (!zset) {
        zset = new Map<string, number>()
        zsets.set(key, zset)
      }

      if (script.includes('ZREMRANGEBYSCORE')) {
        const [maxArg, nowMsArg, expiresAtMsArg, leaseIdArg] = args
        const nowMs = Number(nowMsArg)
        for (const [member, score] of zset.entries()) {
          if (score <= nowMs)
            zset.delete(member)
        }
        if (zset.size < Number(maxArg)) {
          zset.set(String(leaseIdArg), Number(expiresAtMsArg))
          return zset.size
        }
        return -1
      }

      if (script.includes('ZSCORE')) {
        const [expiresAtMsArg, leaseIdArg] = args
        const leaseId = String(leaseIdArg)
        if (zset.has(leaseId)) {
          zset.set(leaseId, Number(expiresAtMsArg))
          return 1
        }
        return 0
      }

      if (script.includes('ZREM')) {
        const [leaseIdArg] = args
        return zset.delete(String(leaseIdArg)) ? 1 : 0
      }

      return 0
    }),
  }
}

describe('per-user LLM concurrency guard', () => {
  it('enforces the per-user in-flight limit and releases leases idempotently', async () => {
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
    await release1() // idempotent second call must not affect other leases
    const release3 = await guard.acquire('user-a')
    await expect(guard.acquire('user-a')).rejects.toMatchObject({ statusCode: 429 })

    await release2()
    await release3()
    await releaseOther()
  })

  it('renews active leases across long streams and prevents stale releases from removing replacement leases', async () => {
    vi.useFakeTimers()
    try {
      let currentTime = 10_000
      const redis = createFakeRedis()
      const guard = createUserConcurrencyGuard(redis as any, {
        maxConcurrent: 1,
        ttlSeconds: 3,
        renewIntervalMs: 1_000,
        now: () => currentTime,
      })

      const releaseLong = await guard.acquire('user-long')

      // Advance past initial 3s TTL with heartbeat renewals active.
      currentTime += 1_000
      await vi.advanceTimersByTimeAsync(1_000)
      currentTime += 1_000
      await vi.advanceTimersByTimeAsync(1_000)
      currentTime += 2_000
      await vi.advanceTimersByTimeAsync(1_000)

      // Lease was renewed and still blocks concurrent requests.
      await expect(guard.acquire('user-long')).rejects.toMatchObject({ statusCode: 429 })
      await releaseLong()

      // Simulate an orphaned lease expiring before its owner eventually calls release().
      const releaseStale = await guard.acquire('user-stale')
      currentTime += 10_000 // jump past expiration without firing timers
      const releaseReplacement = await guard.acquire('user-stale')
      await releaseStale()

      // Releasing the expired lease must NOT evict the replacement lease.
      await expect(guard.acquire('user-stale')).rejects.toMatchObject({ statusCode: 429 })
      await releaseReplacement()
      const releaseAfter = await guard.acquire('user-stale')
      await releaseAfter()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('invokes onRejected callback when per-user concurrency limit is exceeded', async () => {
    const redis = createFakeRedis()
    const onRejected = vi.fn()
    const guard = createUserConcurrencyGuard(redis as any, { maxConcurrent: 1, ttlSeconds: 30, onRejected })

    const release = await guard.acquire('user-metric')
    await expect(guard.acquire('user-metric')).rejects.toMatchObject({
      statusCode: 429,
      errorCode: 'TOO_MANY_CONCURRENT_REQUESTS',
    })
    expect(onRejected).toHaveBeenCalledTimes(1)
    expect(onRejected).toHaveBeenCalledWith('user-metric')
    await release()
  })
})
