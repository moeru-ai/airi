import type { StreamConsumer, StreamConsumerOptions } from '@proj-airi/backend-shared/redis-stream'
import type Redis from 'ioredis'

import type { ProductEventService } from '../services/domain/product-events'
import type { UserDeletionExecutor } from '../services/domain/user-deletion'

import {
  accountEventsStream,
  authEventsStream,
  createStreamConsumer,
} from '@proj-airi/backend-shared/redis-stream'

export const API_USER_DELETION_GROUP = 'api-user-deletion'
export const API_USER_DELETION_DLQ = 'account-events:api-user-deletion:dead'
export const API_AUTH_EVENTS_GROUP = 'api-auth-events'
export const API_AUTH_EVENTS_DLQ = 'auth-events:api-auth-events:dead'

export interface ApiStreamConsumersInput {
  redis: Redis
  userDeletionService: Pick<UserDeletionExecutor, 'softDeleteAll'>
  productEventService: Pick<ProductEventService, 'track'>
  /** Stable per-replica consumer ID inside each consumer group. */
  consumerName: string
  /** Optional timing overrides used by tests. */
  timing?: Pick<StreamConsumerOptions, 'blockMs' | 'claimMinIdleMs' | 'count' | 'maxDeliveries'>
}

export interface ApiStreamConsumers {
  userDeletionConsumer: StreamConsumer
  authEventsConsumer: StreamConsumer
  start: () => Promise<void>
  stop: () => Promise<void>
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

  return {
    userDeletionConsumer,
    authEventsConsumer,
    async start() {
      await userDeletionConsumer.start()
      try {
        await authEventsConsumer.start()
      }
      catch (error) {
        await userDeletionConsumer.stop()
        throw error
      }
    },
    async stop() {
      await Promise.all([
        userDeletionConsumer.stop(),
        authEventsConsumer.stop(),
      ])
    },
  }
}
