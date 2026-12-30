import { env } from 'node:process'

import * as v from 'valibot'

import { createDrizzle } from '../libs/db'
import { createS3ObjectStore } from '../services/adapters/object-store'
import { S3EnvironmentSchema } from '../services/adapters/s3-config'
import { feedbackScreenshotPurpose } from '../services/domain/feedback'
import { createUploadSessionService } from '../services/domain/upload-sessions'

/** Run one bounded batch from the external scheduler without starting an API instance. */
async function main() {
  const config = v.parse(S3EnvironmentSchema, env)
  const databaseUrl = v.parse(v.pipe(v.string(), v.nonEmpty()), env.DATABASE_URL)
  const store = createS3ObjectStore(config)
  const { db, pool } = createDrizzle({
    DATABASE_URL: databaseUrl,
    DB_POOL_MAX: 1,
    DB_POOL_CONNECTION_TIMEOUT_MS: 5000,
    DB_POOL_IDLE_TIMEOUT_MS: 30000,
    DB_POOL_KEEPALIVE_INITIAL_DELAY_MS: 10000,
  })
  try {
    await createUploadSessionService(store).reclaimExpired(db, feedbackScreenshotPurpose)
  }
  finally {
    store.dispose()
    await pool.end()
  }
}

await main()
