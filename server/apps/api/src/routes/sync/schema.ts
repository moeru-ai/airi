import { SyncCategorySchema } from '@proj-airi/server-sdk-shared'
import { array, digits, integer, maxValue, minValue, number, object, optional, parse, pipe, safeInteger, string, transform } from 'valibot'

import { FEED_MAX_LIMIT } from '../../services/domain/sync-feed'

const DecimalSchema = pipe(string(), digits(), transform(Number), number(), safeInteger())

/** The query of `GET /api/v1/sync/changes`. */
export const SyncChangesQuerySchema = object({
  /** The cursor of the last response. Without it, the read starts from the first change. */
  since: optional(pipe(DecimalSchema, minValue(0)), '0'),
  limit: optional(pipe(DecimalSchema, integer(), minValue(1), maxValue(FEED_MAX_LIMIT))),
  /** A list of categories with commas between them. Without it, the response has each category. */
  categories: optional(pipe(
    string(),
    transform(value => parse(array(SyncCategorySchema), value.split(','))),
  )),
})
