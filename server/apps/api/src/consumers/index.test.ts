import { accountEventsStream, authEventsStream, createStreamPublisher } from '@proj-airi/backend-shared/redis-stream'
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
    expect(track).not.toHaveBeenCalled()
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
})
