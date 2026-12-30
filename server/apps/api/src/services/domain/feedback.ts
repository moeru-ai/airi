import type { Database } from '../../libs/db'
import type { ObjectStore } from '../adapters/object-store'

import { Buffer } from 'node:buffer'

import { ApiError, createConflictError } from '@proj-airi/backend-shared/http'
import { and, eq, isNull, lt, ne } from 'drizzle-orm'

import * as v from 'valibot'

import { appFeedback } from '../../schemas/feedback'
import { uploadSessions } from '../../schemas/upload-sessions'
import { createUploadSessionService } from './upload-sessions'

const purpose = 'feedback-screenshot'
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
  const uploads = createUploadSessionService(store)

  /** Reclaim abandoned reservations after their signed URLs expire, or all objects on account removal. */
  async function clean(ownerId: string, all = false) {
    const filter = and(eq(uploadSessions.ownerId, ownerId), eq(uploadSessions.purpose, purpose), all ? undefined : and(ne(uploadSessions.status, 'completed'), lt(uploadSessions.expiresAt, new Date())))
    const rows = await db.update(uploadSessions).set({ status: 'aborted' }).where(filter).returning()
    for (const row of rows) {
      await store.deleteObject(row.objectKey)
      await db.delete(uploadSessions).where(eq(uploadSessions.id, row.id))
    }
  }

  return {
    /** Reserve at most one screenshot per report and reissue the same target for a retry. */
    async reserve(ownerId: string, input: v.InferOutput<typeof ScreenshotSchema>) {
      await clean(ownerId)
      const session = await db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)
        const prior = await uploads.findByRequest(tx, ownerId, purpose, input.requestId)
        if (prior) {
          if (prior.expectedSize !== input.size || prior.expectedSha256 !== input.sha256)
            throw createConflictError('Screenshot differs from the existing reservation')
          if (prior.status === 'aborted')
            throw new ApiError(410, 'UPLOAD_EXPIRED', 'Start a new upload')
          return prior
        }
        const quota = await uploads.reservedBytes(tx, ownerId, purpose, input.requestId)
        if (quota.total + input.size > 5 * maxSize)
          throw new ApiError(429, 'UPLOAD_LIMIT', 'Too many pending screenshots')
        return uploads.reserve(tx, {
          ...input,
          ownerId,
          purpose,
          subjectId: input.requestId,
          contentType: 'image/jpeg',
          keyFor: id => `feedback/${id}.jpg`,
        })
      })
      return { uploadId: session.id, upload: session.status === 'completed' ? null : await uploads.createTarget(session) }
    },

    /** Verify bytes before the transaction and commit the report and upload state atomically. */
    async submit(ownerId: string, input: v.InferOutput<typeof FeedbackSchema>) {
      const { screenshotUploadId, ...report } = input
      const session = screenshotUploadId ? await uploads.findOwned(db, ownerId, screenshotUploadId) : undefined
      if (screenshotUploadId && (!session || session.purpose !== purpose || session.subjectId !== report.requestId || session.status === 'aborted'))
        throw createConflictError('Invalid screenshot reservation')
      if (session?.status === 'pending')
        await uploads.verify(db, session, { signature: Buffer.from([0xFF, 0xD8, 0xFF]) })

      return db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)
        const [inserted] = await tx.insert(appFeedback).values({
          ownerId,
          ...report,
          screenshotKey: session?.objectKey,
          screenshotSize: session?.expectedSize,
          screenshotSha256: session?.expectedSha256,
          screenshotType: session?.contentType,
        }).onConflictDoNothing().returning({ requestId: appFeedback.requestId })
        if (inserted) {
          if (session && (session.expiresAt <= new Date() || !await uploads.markCompleted(tx, session.id)))
            throw createConflictError('Screenshot no longer pending')
          return { receipt: inserted, isNew: true }
        }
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

    /** Remove signed-upload metadata and private files during account deletion. */
    async deleteAllForUser(ownerId: string) {
      await clean(ownerId, true)
      await db.delete(appFeedback).where(eq(appFeedback.ownerId, ownerId))
    },
  }
}
