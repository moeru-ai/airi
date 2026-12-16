import { describe, expect, it, vi } from 'vitest'

import { createStreamPublisher } from '../stream'
import { createTestRedis, readStreamFields } from '../tests/redis'
import { accountEventsStream } from './account-events'
import { authEventsStream } from './auth-events'
import { cloudEventsStream } from './cloud-events'

describe('accountEventsStream', () => {
  it('publishes the contract payloads at version 1 with the user ID in the payload', async () => {
    const redis = createTestRedis()
    const publisher = createStreamPublisher(redis, accountEventsStream)
    const occurredAt = new Date('2026-10-18T00:00:00.000Z')

    await publisher.publish('subscription.renewed', {
      id: 'revenuecat:evt-1',
      occurredAt,
      payload: { userId: 'user-1', plan: 'rc_go_monthly', periodEnd: '2026-11-18T00:00:00.000Z' },
    })
    await publisher.publish('subscription.payment_failed', {
      id: 'revenuecat:evt-2',
      occurredAt,
      payload: { userId: 'user-1', plan: 'rc_go_monthly' },
    })
    await publisher.publish('user.deleted', { id: 'user-deletion:user-1', occurredAt, payload: { userId: 'user-1' } })

    expect(await readStreamFields(redis, 'account-events')).toEqual([
      {
        id: 'revenuecat:evt-1',
        type: 'subscription.renewed',
        version: '1',
        occurredAt: '2026-10-18T00:00:00.000Z',
        payload: '{"userId":"user-1","plan":"rc_go_monthly","periodEnd":"2026-11-18T00:00:00.000Z"}',
      },
      {
        id: 'revenuecat:evt-2',
        type: 'subscription.payment_failed',
        version: '1',
        occurredAt: '2026-10-18T00:00:00.000Z',
        payload: '{"userId":"user-1","plan":"rc_go_monthly"}',
      },
      {
        id: 'user-deletion:user-1',
        type: 'user.deleted',
        version: '1',
        occurredAt: '2026-10-18T00:00:00.000Z',
        payload: '{"userId":"user-1"}',
      },
    ])
  })

  it('trims the stream approximately at 100000 entries', async () => {
    const redis = createTestRedis()
    const xadd = vi.spyOn(redis, 'xadd')

    await createStreamPublisher(redis, accountEventsStream).publish('user.deleted', { id: 'user-deletion:user-1', payload: { userId: 'user-1' } })

    expect(xadd.mock.calls[0]?.slice(0, 5)).toEqual(['account-events', 'MAXLEN', '~', 100_000, '*'])
  })

  it('rejects a payload without a user ID or with fields outside the contract', async () => {
    const redis = createTestRedis()
    const publisher = createStreamPublisher(redis, accountEventsStream)

    await expect(publisher.publish('user.deleted', { id: 'user-deletion:', payload: { userId: '' } })).rejects.toThrow()
    await expect(publisher.publish('subscription.payment_failed', {
      id: 'revenuecat:evt-3',
      payload: { userId: 'user-1', plan: 'rc_go_monthly', reason: 'card_declined' } as never,
    })).rejects.toThrow()

    expect(await readStreamFields(redis, 'account-events')).toEqual([])
  })
})

describe('authEventsStream', () => {
  it('publishes user.signed_up at version 1 on the dedicated auth-events stream', async () => {
    const redis = createTestRedis()
    const publisher = createStreamPublisher(redis, authEventsStream)
    const occurredAt = new Date('2026-12-02T00:00:00.000Z')

    await publisher.publish('user.signed_up', {
      id: 'user-signup:user-1',
      occurredAt,
      payload: {
        userId: 'user-1',
        source: 'better-auth.user.create',
      },
    })

    expect(await readStreamFields(redis, 'auth-events')).toEqual([
      {
        id: 'user-signup:user-1',
        type: 'user.signed_up',
        version: '1',
        occurredAt: '2026-12-02T00:00:00.000Z',
        payload: '{"userId":"user-1","source":"better-auth.user.create"}',
      },
    ])
  })

  it('rejects unknown sources or extra fields on auth-events', async () => {
    const redis = createTestRedis()
    const publisher = createStreamPublisher(redis, authEventsStream)

    await expect(publisher.publish('user.signed_up', {
      id: 'user-signup:user-1',
      payload: { userId: 'user-1', source: 'manual' } as never,
    })).rejects.toThrow()

    expect(await readStreamFields(redis, 'auth-events')).toEqual([])
  })
})

describe('cloudEventsStream', () => {
  it('publishes daily_checkin.completed at version 1 on cloud-events', async () => {
    const redis = createTestRedis()
    const publisher = createStreamPublisher(redis, cloudEventsStream)
    const occurredAt = new Date('2026-12-06T00:00:00.000Z')

    await publisher.publish('daily_checkin.completed', {
      id: 'daily-checkin:user-1:2026-12-06',
      occurredAt,
      payload: {
        userId: 'user-1',
        day: '2026-12-06',
        grantedFlux: 5,
        rewardFlux: 5,
      },
    })

    expect(await readStreamFields(redis, 'cloud-events')).toEqual([
      {
        id: 'daily-checkin:user-1:2026-12-06',
        type: 'daily_checkin.completed',
        version: '1',
        occurredAt: '2026-12-06T00:00:00.000Z',
        payload: '{"userId":"user-1","day":"2026-12-06","grantedFlux":5,"rewardFlux":5}',
      },
    ])
  })

  it('rejects malformed day strings or negative flux amounts on cloud-events', async () => {
    const redis = createTestRedis()
    const publisher = createStreamPublisher(redis, cloudEventsStream)

    await expect(publisher.publish('daily_checkin.completed', {
      id: 'daily-checkin:user-1:bad-day',
      payload: { userId: 'user-1', day: '12/06/2026', grantedFlux: 5, rewardFlux: 5 },
    })).rejects.toThrow()
    await expect(publisher.publish('daily_checkin.completed', {
      id: 'daily-checkin:user-1:neg',
      payload: { userId: 'user-1', day: '2026-12-06', grantedFlux: -1, rewardFlux: 5 },
    })).rejects.toThrow()

    expect(await readStreamFields(redis, 'cloud-events')).toEqual([])
  })
})
