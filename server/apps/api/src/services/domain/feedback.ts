import type { Database } from '../../libs/db'
import type { ObjectStore } from '../adapters/object-store'

import { createConflictError } from '@proj-airi/backend-shared/http'
import { and, eq, isNull } from 'drizzle-orm'

import * as v from 'valibot'

import { appFeedback } from '../../schemas/feedback'
import { createScreenshotUploads } from './upload-sessions'

export const feedbackScreenshotPurpose = 'feedback-screenshot'
const requestId = v.pipe(v.string(), v.uuid(), v.toLowerCase())
const maxSize = 2 * 1024 * 1024

export const ScreenshotSchema = v.strictObject({
  requestId,
  size: v.pipe(v.number(), v.integer(), v.minValue(3), v.maxValue(maxSize)),
  sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
})

export const FeedbackSchema = v.strictObject({
  requestId,
  message: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000), v.check(value => !value.includes('\0'))),
  appVersion: v.pipe(v.string(), v.maxLength(64), v.regex(/^[a-z0-9][\w.+-]*$/i)),
  screenshotUploadId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
})

/** Bind private, write-once screenshots to a single report, outside the account sync feed. */
export function createFeedbackService(db: Database, store: ObjectStore) {
  const uploads = createScreenshotUploads(db, store, {
    purpose: feedbackScreenshotPurpose,
    maxPendingBytes: 5 * maxSize,
    keyFor: id => `feedback/${id}.jpg`,
  })

  return {
    reserve: uploads.reserve,

    /** Accept a replay only when the report and attachment match the first submission. */
    async submit(ownerId: string, input: v.InferOutput<typeof FeedbackSchema>) {
      const { screenshotUploadId, ...report } = input
      return uploads.persist(ownerId, report.requestId, screenshotUploadId, async (tx, session) => {
        const [inserted] = await tx.insert(appFeedback).values({
          ownerId,
          ...report,
          screenshotKey: session?.objectKey,
          screenshotSize: session?.expectedSize,
          screenshotSha256: session?.expectedSha256,
          screenshotType: session?.contentType,
        }).onConflictDoNothing().returning({ requestId: appFeedback.requestId })
        if (inserted)
          return { receipt: inserted, isNew: true }
        const [existing] = await tx.select({ requestId: appFeedback.requestId }).from(appFeedback).where(and(
          eq(appFeedback.ownerId, ownerId),
          eq(appFeedback.requestId, report.requestId),
          eq(appFeedback.message, report.message),
          eq(appFeedback.appVersion, report.appVersion),
          session ? eq(appFeedback.screenshotKey, session.objectKey) : isNull(appFeedback.screenshotKey),
        ))
        if (!existing)
          throw createConflictError('Feedback request ID already used')
        return { receipt: existing, isNew: false }
      })
    },

    /** Keep the deletion markers independent of the user foreign key cascade. */
    async deleteAllForUser(ownerId: string) {
      await uploads.retire(ownerId, async (tx) => {
        await tx.delete(appFeedback).where(eq(appFeedback.ownerId, ownerId))
      })
    },
  }
}
