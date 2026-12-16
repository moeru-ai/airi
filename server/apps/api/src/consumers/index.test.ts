import { accountEventsStream, authEventsStream, cloudEventsStream, createStreamPublisher } from '@proj-airi/backend-shared/redis-stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readStreamFields } from '../libs/tests/redis'
import { createStreamGroupTestRedis } from '../libs/tests/redis-stream-groups'
import { API_USER_DELETION_DLQ, createApiStreamConsumers } from './index'

const stops: (() => Promise<void>)[] = []

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()))
})

describe('createApiStreamConsumers', () => {
  it('runs userDeletionService.softDeleteAll when account-events delivers user.deleted', async () => {
    const redis = createStreamGroupTestRedis()
    const softDeleteAll = vi.fn(async () => {})
    const track = vi.fn(async () => {})
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll },
      productEventService: { track },
      consumerName: 'api-test-1',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    const accountEvents = createStreamPublisher(redis, accountEventsStream)
    await accountEvents.publish('user.deleted', {
      id: 'user-deletion:user-1',
      payload: { userId: 'user-1' },
    })

    await vi.waitFor(() => expect(softDeleteAll).toHaveBeenCalledTimes(1))
    expect(softDeleteAll).toHaveBeenCalledWith({
      userId: 'user-1',
      reason: 'user-requested',
    })
    await vi.waitFor(() => expect(track).toHaveBeenCalledTimes(1))
    expect(track).toHaveBeenCalledWith({
      userId: 'user-1',
      feature: 'auth',
      action: 'account_deleted',
      status: 'succeeded',
      source: 'account-events',
      eventId: 'user-deletion:user-1',
    })
    expect(await readStreamFields(redis, API_USER_DELETION_DLQ)).toEqual([])
  })

  it('retries failed user.deleted cleanups until softDeleteAll succeeds', async () => {
    const redis = createStreamGroupTestRedis()
    const softDeleteAll = vi.fn()
      .mockRejectedValueOnce(new Error('transient db timeout'))
      .mockResolvedValueOnce(undefined)
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll },
      productEventService: { track: vi.fn(async () => {}) },
      consumerName: 'api-test-2',
      timing: { blockMs: 50, claimMinIdleMs: 50 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    await createStreamPublisher(redis, accountEventsStream).publish('user.deleted', {
      id: 'user-deletion:user-2',
      payload: { userId: 'user-2' },
    })

    await vi.waitFor(() => expect(softDeleteAll).toHaveBeenCalledTimes(2))
    expect(await readStreamFields(redis, API_USER_DELETION_DLQ)).toEqual([])
  })

  it('forwards auth-events user.signed_up to productEventService with stable eventId', async () => {
    const redis = createStreamGroupTestRedis()
    const softDeleteAll = vi.fn(async () => {})
    const track = vi.fn(async () => {})
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll },
      productEventService: { track },
      consumerName: 'api-test-3',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    await createStreamPublisher(redis, authEventsStream).publish('user.signed_up', {
      id: 'user-signup:user-3',
      payload: {
        userId: 'user-3',
        source: 'better-auth.user.create',
      },
    })

    await vi.waitFor(() => expect(track).toHaveBeenCalledTimes(1))
    expect(track).toHaveBeenCalledWith({
      userId: 'user-3',
      feature: 'auth',
      action: 'user_signed_up',
      status: 'succeeded',
      source: 'better-auth.user.create',
      eventId: 'user-signup:user-3',
    })
    expect(softDeleteAll).not.toHaveBeenCalled()
  })

  it('forwards cloud-events daily_checkin.completed to productEventService with stable eventId', async () => {
    const redis = createStreamGroupTestRedis()
    const softDeleteAll = vi.fn(async () => {})
    const track = vi.fn(async () => {})
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll },
      productEventService: { track },
      consumerName: 'api-test-4',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    await createStreamPublisher(redis, cloudEventsStream).publish('daily_checkin.completed', {
      id: 'daily-checkin:user-4:2026-12-06',
      payload: {
        userId: 'user-4',
        day: '2026-12-06',
        grantedFlux: 5,
        rewardFlux: 5,
      },
    })

    await vi.waitFor(() => expect(track).toHaveBeenCalledTimes(1))
    expect(track).toHaveBeenCalledWith({
      userId: 'user-4',
      feature: 'retention',
      action: 'daily_checkin_completed',
      status: 'succeeded',
      source: 'cloud.checkin',
      eventId: 'daily-checkin:user-4:2026-12-06',
      metadata: {
        day: '2026-12-06',
        granted_flux: 5,
        reward_flux: 5,
      },
    })
    expect(softDeleteAll).not.toHaveBeenCalled()
  })

  it('forwards optional streak fields on cloud-events daily_checkin.completed when present', async () => {
    const redis = createStreamGroupTestRedis()
    const softDeleteAll = vi.fn(async () => {})
    const track = vi.fn(async () => {})
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll },
      productEventService: { track },
      consumerName: 'api-test-5',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    await createStreamPublisher(redis, cloudEventsStream).publish('daily_checkin.completed', {
      id: 'daily-checkin:user-5:2026-12-08',
      payload: {
        userId: 'user-5',
        day: '2026-12-08',
        grantedFlux: 5,
        rewardFlux: 5,
        currentStreak: 3,
        longestStreak: 7,
        totalDays: 12,
        client: 'desktop',
      },
    })

    await vi.waitFor(() => expect(track).toHaveBeenCalledTimes(1))
    expect(track).toHaveBeenCalledWith({
      userId: 'user-5',
      feature: 'retention',
      action: 'daily_checkin_completed',
      status: 'succeeded',
      source: 'cloud.checkin',
      eventId: 'daily-checkin:user-5:2026-12-08',
      metadata: {
        day: '2026-12-08',
        granted_flux: 5,
        reward_flux: 5,
        current_streak: 3,
        longest_streak: 7,
        total_days: 12,
        client: 'desktop',
      },
    })
  })
})
