import { ApiError } from '@proj-airi/backend-shared/http'
import { accountEventsStream, authEventsStream, cloudEventsStream, createStreamPublisher } from '@proj-airi/backend-shared/redis-stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readStreamFields } from '../libs/tests/redis'
import { createStreamGroupTestRedis } from '../libs/tests/redis-stream-groups'
import { API_CLOUD_EVENTS_DLQ, API_USER_DELETION_DLQ, createApiStreamConsumers } from './index'

const stops: (() => Promise<void>)[] = []

function unusedMarketItemService() {
  return { receiveAcquisition: vi.fn(async () => true), receiveUpdate: vi.fn(async () => {}) }
}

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
      marketItemService: unusedMarketItemService(),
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
      marketItemService: unusedMarketItemService(),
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
      marketItemService: unusedMarketItemService(),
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
      marketItemService: unusedMarketItemService(),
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
      marketItemService: unusedMarketItemService(),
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

  it('hands each kind of market item to the market service, in both event shapes', async () => {
    const redis = createStreamGroupTestRedis()
    const marketItemService = unusedMarketItemService()
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll: vi.fn(async () => {}) },
      productEventService: { track: vi.fn(async () => {}) },
      marketItemService,
      consumerName: 'api-test-6',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    const file = { url: 'https://example.com/v1/market/files/a', sha256: 'a'.repeat(64), byteSize: 10, contentType: 'image/png' }
    const cloudEvents = createStreamPublisher(redis, cloudEventsStream)
    await cloudEvents.publish('market.item_acquired', {
      id: 'market-acquire-1',
      payload: { userId: 'user-6', itemId: 'item-1', kind: 'character', version: 2, content: { card: { name: 'Iru' } } },
    })
    await cloudEvents.publish('market.item_acquired', {
      id: 'market-acquire-2',
      payload: { userId: 'user-6', itemId: 'item-2', kind: 'background', version: 1, title: 'Room', content: { url: file.url }, files: [file] },
    })
    const terms = { redistribution: true, modification: 'share' as const, commercialUse: false, attribution: true }
    const requirement = { itemId: 'item-2', kind: 'background' as const, version: 1, title: 'Room', content: { url: file.url }, files: [file], localId: 'bg-room', terms }
    await cloudEvents.publish('market.item_acquired', {
      id: 'market-acquire-3',
      payload: { userId: 'user-6', itemId: 'item-3', kind: 'character', version: 1, content: { card: { name: 'Nova' } }, requires: [requirement], terms },
    })
    await cloudEvents.publish('market.item_updated', {
      id: 'market-item-updated:item-1:3',
      payload: { itemId: 'item-1', version: 3 },
    })
    await cloudEvents.publish('market.item_updated', {
      id: 'market-item-updated:item-2:2',
      payload: { itemId: 'item-2', kind: 'background', version: 2 },
    })

    await vi.waitFor(() => expect(marketItemService.receiveUpdate).toHaveBeenCalledTimes(2))
    expect(marketItemService.receiveAcquisition).toHaveBeenCalledTimes(3)
    expect(marketItemService.receiveAcquisition).toHaveBeenNthCalledWith(1, {
      eventId: 'market-acquire-1',
      userId: 'user-6',
      itemId: 'item-1',
      kind: 'character',
      version: 2,
      content: { card: { name: 'Iru' } },
    })
    expect(marketItemService.receiveAcquisition).toHaveBeenNthCalledWith(2, {
      eventId: 'market-acquire-2',
      userId: 'user-6',
      itemId: 'item-2',
      kind: 'background',
      version: 1,
      title: 'Room',
      content: { url: file.url },
      files: [file],
    })
    expect(marketItemService.receiveAcquisition).toHaveBeenNthCalledWith(3, {
      eventId: 'market-acquire-3',
      userId: 'user-6',
      itemId: 'item-3',
      kind: 'character',
      version: 1,
      content: { card: { name: 'Nova' } },
      requires: [requirement],
      terms,
    })
    expect(marketItemService.receiveUpdate).toHaveBeenNthCalledWith(1, { itemId: 'item-1', version: 3 })
    expect(marketItemService.receiveUpdate).toHaveBeenNthCalledWith(2, { itemId: 'item-2', kind: 'background', version: 2 })
    expect(await readStreamFields(redis, API_CLOUD_EVENTS_DLQ)).toEqual([])
  })

  it('dead-letters a market item whose content the account cannot hold', async () => {
    const redis = createStreamGroupTestRedis()
    const marketItemService = unusedMarketItemService()
    marketItemService.receiveAcquisition.mockResolvedValue(false)
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll: vi.fn(async () => {}) },
      productEventService: { track: vi.fn(async () => {}) },
      marketItemService,
      consumerName: 'api-test-8',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    // A model from a Cloud before `files`: the account cannot point at its file.
    await createStreamPublisher(redis, cloudEventsStream).publish('market.item_acquired', {
      id: 'market-acquire-4',
      payload: { userId: 'user-8', itemId: 'item-4', kind: 'model', version: 1, content: { format: 'vrm', url: 'https://example.com/m.vrm' } },
    })

    await vi.waitFor(async () => expect(await readStreamFields(redis, API_CLOUD_EVENTS_DLQ)).toHaveLength(1))
    expect(marketItemService.receiveAcquisition).toHaveBeenCalledTimes(1)
  })

  it('dead-letters a market item of a kind that the stream does not know', async () => {
    const redis = createStreamGroupTestRedis()
    const marketItemService = unusedMarketItemService()
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll: vi.fn(async () => {}) },
      productEventService: { track: vi.fn(async () => {}) },
      marketItemService,
      consumerName: 'api-test-9',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    await redis.xadd(cloudEventsStream.key, '*', 'id', 'market-acquire-5', 'type', 'market.item_acquired', 'version', '1', 'occurredAt', '2027-01-01T00:00:00.000Z', 'payload', JSON.stringify({ userId: 'user-9', itemId: 'item-5', kind: 'sticker', version: 1, content: {} }))

    await vi.waitFor(async () => expect(await readStreamFields(redis, API_CLOUD_EVENTS_DLQ)).toHaveLength(1))
    expect(marketItemService.receiveAcquisition).not.toHaveBeenCalled()
  })

  it('dead-letters a market character that the card rules reject instead of retrying it', async () => {
    const redis = createStreamGroupTestRedis()
    const marketItemService = unusedMarketItemService()
    marketItemService.receiveAcquisition.mockRejectedValue(new ApiError(400, 'INVALID_REQUEST', 'Invalid card field'))
    const consumers = createApiStreamConsumers({
      redis,
      userDeletionService: { softDeleteAll: vi.fn(async () => {}) },
      productEventService: { track: vi.fn(async () => {}) },
      marketItemService,
      consumerName: 'api-test-7',
      timing: { blockMs: 50, claimMinIdleMs: 20 },
    })

    await consumers.start()
    stops.push(() => consumers.stop())

    await createStreamPublisher(redis, cloudEventsStream).publish('market.item_acquired', {
      id: 'market-acquire-3',
      payload: { userId: 'user-7', itemId: 'item-3', kind: 'character', version: 1, content: { card: { name: 7 } } },
    })

    await vi.waitFor(async () => expect(await readStreamFields(redis, API_CLOUD_EVENTS_DLQ)).toHaveLength(1))
    expect(marketItemService.receiveAcquisition).toHaveBeenCalledTimes(1)
  })
})
