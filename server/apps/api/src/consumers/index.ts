import type { StreamConsumer, StreamConsumerOptions } from '@proj-airi/backend-shared/redis-stream'
import type Redis from 'ioredis'

import type { MarketCardService } from '../services/domain/market-cards'
import type { ProductEventService } from '../services/domain/product-events'
import type { UserDeletionExecutor } from '../services/domain/user-deletion'

import { errorMessageFrom } from '@moeru/std'
import { ApiError } from '@proj-airi/backend-shared/http'
import {
  accountEventsStream,
  authEventsStream,
  cloudEventsStream,
  createStreamConsumer,
  InvalidStreamEntryError,
} from '@proj-airi/backend-shared/redis-stream'

export const API_USER_DELETION_GROUP = 'api-user-deletion'
export const API_USER_DELETION_DLQ = 'account-events:api-user-deletion:dead'
export const API_AUTH_EVENTS_GROUP = 'api-auth-events'
export const API_AUTH_EVENTS_DLQ = 'auth-events:api-auth-events:dead'
export const API_CLOUD_EVENTS_GROUP = 'api-cloud-events'
export const API_CLOUD_EVENTS_DLQ = 'cloud-events:api-cloud-events:dead'

export interface ApiStreamConsumersInput {
  redis: Redis
  userDeletionService: Pick<UserDeletionExecutor, 'softDeleteAll'>
  productEventService: Pick<ProductEventService, 'track'>
  marketCardService: Pick<MarketCardService, 'receiveAcquisition' | 'receiveUpdate'>
  /** Stable per-replica consumer ID inside each consumer group. */
  consumerName: string
  /** Optional timing overrides used by tests. */
  timing?: Pick<StreamConsumerOptions, 'blockMs' | 'claimMinIdleMs' | 'count' | 'maxDeliveries'>
}

export interface ApiStreamConsumers {
  userDeletionConsumer: StreamConsumer
  authEventsConsumer: StreamConsumer
  cloudEventsConsumer: StreamConsumer
  start: () => Promise<void>
  stop: () => Promise<void>
}

/**
 * Runs a write that a retry cannot fix differently, for example a card that breaks a card rule or an account at its
 * storage limit, and turns its rejection into a dead letter instead of five deliveries.
 */
async function deadLetterRejections(write: () => Promise<unknown>) {
  try {
    await write()
  }
  catch (error) {
    if (error instanceof ApiError && error.statusCode < 500)
      throw new InvalidStreamEntryError(`${error.errorCode}: ${errorMessageFrom(error) ?? 'rejected'}`)
    throw error
  }
}

/**
 * Assembles the API's Redis Stream consumers without coupling to Hono HTTP state.
 * Keeping this boundary HTTP-free lets a future standalone worker entry point reuse it directly.
 */
export function createApiStreamConsumers(input: ApiStreamConsumersInput): ApiStreamConsumers {
  const userDeletionConsumer = createStreamConsumer(
    input.redis,
    accountEventsStream,
    {
      'user.deleted': async (entry) => {
        await input.userDeletionService.softDeleteAll({
          userId: entry.payload.userId,
          reason: 'user-requested',
        })
        await input.productEventService.track({
          userId: entry.payload.userId,
          feature: 'auth',
          action: 'account_deleted',
          status: 'succeeded',
          source: 'account-events',
          eventId: entry.id,
        })
      },
    },
    {
      group: API_USER_DELETION_GROUP,
      consumer: input.consumerName,
      deadLetterKey: API_USER_DELETION_DLQ,
      ...input.timing,
    },
  )

  const authEventsConsumer = createStreamConsumer(
    input.redis,
    authEventsStream,
    {
      'user.signed_up': async (entry) => {
        await input.productEventService.track({
          userId: entry.payload.userId,
          feature: 'auth',
          action: 'user_signed_up',
          status: 'succeeded',
          source: entry.payload.source,
          eventId: entry.id,
        })
      },
    },
    {
      group: API_AUTH_EVENTS_GROUP,
      consumer: input.consumerName,
      deadLetterKey: API_AUTH_EVENTS_DLQ,
      ...input.timing,
    },
  )

  const cloudEventsConsumer = createStreamConsumer(
    input.redis,
    cloudEventsStream,
    {
      'daily_checkin.completed': async (entry) => {
        const metadata: Record<string, string | number | boolean> = {
          day: entry.payload.day,
          granted_flux: entry.payload.grantedFlux,
          reward_flux: entry.payload.rewardFlux,
        }
        if (entry.payload.currentStreak !== undefined)
          metadata.current_streak = entry.payload.currentStreak
        if (entry.payload.longestStreak !== undefined)
          metadata.longest_streak = entry.payload.longestStreak
        if (entry.payload.totalDays !== undefined)
          metadata.total_days = entry.payload.totalDays
        if (entry.payload.client !== undefined)
          metadata.client = entry.payload.client

        await input.productEventService.track({
          userId: entry.payload.userId,
          feature: 'retention',
          action: 'daily_checkin_completed',
          status: 'succeeded',
          source: 'cloud.checkin',
          eventId: entry.id,
          metadata,
        })
      },
      'market.item_acquired': async (entry) => {
        // Only a character has a home in the account so far. Other kinds stay in the Cloud acquisitions.
        if (entry.payload.kind !== 'character')
          return
        await deadLetterRejections(async () => {
          const written = await input.marketCardService.receiveAcquisition({
            eventId: entry.id,
            userId: entry.payload.userId,
            itemId: entry.payload.itemId,
            version: entry.payload.version,
            content: entry.payload.content,
          })
          if (!written)
            throw new InvalidStreamEntryError('a character item without content.card')
        })
      },
      'market.item_updated': async (entry) => {
        await input.marketCardService.receiveUpdate({ itemId: entry.payload.itemId, version: entry.payload.version })
      },
    },
    {
      group: API_CLOUD_EVENTS_GROUP,
      consumer: input.consumerName,
      deadLetterKey: API_CLOUD_EVENTS_DLQ,
      ...input.timing,
    },
  )

  return {
    userDeletionConsumer,
    authEventsConsumer,
    cloudEventsConsumer,
    async start() {
      await userDeletionConsumer.start()
      try {
        await authEventsConsumer.start()
      }
      catch (error) {
        await userDeletionConsumer.stop()
        throw error
      }
      try {
        await cloudEventsConsumer.start()
      }
      catch (error) {
        await Promise.all([
          authEventsConsumer.stop(),
          userDeletionConsumer.stop(),
        ])
        throw error
      }
    },
    async stop() {
      await Promise.all([
        userDeletionConsumer.stop(),
        authEventsConsumer.stop(),
        cloudEventsConsumer.stop(),
      ])
    },
  }
}
