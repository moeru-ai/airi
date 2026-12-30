import type { Database } from '../../libs/db'
import type { UploadSession } from '../../schemas/upload-sessions'
import type { ObjectStore } from '../adapters/object-store'

import { Buffer } from 'node:buffer'

import { ApiError, createConflictError } from '@proj-airi/backend-shared/http'
import { addHours, addSeconds, isAfter, isBefore } from 'date-fns'
import { and, eq, gt, inArray, lte, ne, sql } from 'drizzle-orm'

import { uploadSessions } from '../../schemas/upload-sessions'
import { nanoid } from '../../utils/id'
import { signWriteOnceUpload, uploadedObjectMismatch } from './direct-upload'

/** Database handle or open transaction. */
export type DatabaseExecutor = Pick<Database, 'select' | 'insert' | 'update' | 'execute'>

/** Lifetime of a reservation. Signed URLs are re-issued on replay and expire sooner. */
const SESSION_TTL_HOURS = 1

export interface ReserveUploadInput {
  ownerId: string
  /** Business purpose chosen by the server route, for example `display-model`. */
  purpose: string
  /** The business record that the upload belongs to. */
  subjectId: string
  /** Client idempotency key. A retry with the same key returns the same session. */
  requestId: string
  contentType: string
  size: number
  /** Lowercase hex SHA-256 of the full body. */
  sha256: string
  /** Builds the object key. The client never chooses it. */
  keyFor: (uploadId: string) => string
}

export interface VerifyUploadOptions {
  /** Required leading bytes of the object, for format signature checks. */
  signature?: Buffer
}

function isMissingObject(error: unknown) {
  return typeof error === 'object' && error !== null && '$metadata' in error
    && (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404
}

/**
 * Generic direct-upload sessions over the shared object store.
 *
 * Use when:
 * - A business domain needs the client to upload bytes straight to object storage.
 *
 * Expects:
 * - The domain authorizes the owner and decides what the bytes mean. Sessions only prove that
 *   the expected bytes arrived at a server-chosen key.
 *
 * Returns:
 * - Methods that accept a database executor, so a domain can reserve quota and a session in one transaction.
 */
export function createUploadSessionService(objectStore: ObjectStore) {
  return {
    /** Serializes quota decisions for one owner. Call first inside a transaction. */
    async lockOwner(executor: DatabaseExecutor, ownerId: string) {
      await executor.execute(sql`select pg_advisory_xact_lock(hashtext(${ownerId}))`)
    },

    async findByRequest(executor: DatabaseExecutor, ownerId: string, purpose: string, requestId: string) {
      const [session] = await executor.select().from(uploadSessions).where(and(
        eq(uploadSessions.ownerId, ownerId),
        eq(uploadSessions.purpose, purpose),
        eq(uploadSessions.requestId, requestId),
      ))
      return session
    },

    async findOwned(executor: DatabaseExecutor, ownerId: string, uploadId: string) {
      const [session] = await executor.select().from(uploadSessions).where(and(
        eq(uploadSessions.ownerId, ownerId),
        eq(uploadSessions.id, uploadId),
      ))
      return session
    },

    /** Keep the object key until issued PUTs expire, even after the owner is gone. */
    async abandonOwner(executor: DatabaseExecutor, ownerId: string, purpose: string) {
      await this.lockOwner(executor, ownerId)
      await executor.update(uploadSessions).set({ status: 'aborted' }).where(and(
        eq(uploadSessions.ownerId, ownerId),
        eq(uploadSessions.purpose, purpose),
        ne(uploadSessions.status, 'aborted'),
      ))
    },

    /** Recheck eligibility on update so a concurrent completion cannot lose its object. */
    async reclaimExpired(db: Database, purpose: string, ownerId?: string) {
      const expired = and(
        eq(uploadSessions.purpose, purpose),
        ownerId === undefined ? undefined : eq(uploadSessions.ownerId, ownerId),
        ne(uploadSessions.status, 'completed'),
        lte(uploadSessions.expiresAt, new Date()),
      )
      const batch = db.select({ id: uploadSessions.id }).from(uploadSessions).where(expired).orderBy(uploadSessions.expiresAt, uploadSessions.id).limit(100)
      const rows = await db.update(uploadSessions).set({ status: 'aborted' }).where(and(expired, inArray(uploadSessions.id, batch))).returning({ id: uploadSessions.id, key: uploadSessions.objectKey })
      let failures = 0
      for (const row of rows) {
        try {
          await objectStore.deleteObject(row.key)
          await db.delete(uploadSessions).where(eq(uploadSessions.id, row.id))
        }
        catch {
          // Leave the marker for retry without blocking other objects in the batch.
          failures++
        }
      }
      if (failures)
        throw new Error('Could not reclaim all expired upload sessions')
    },

    /** Issued URLs stay usable after abort. Count them until their reservation expires. */
    async reservedBytes(executor: DatabaseExecutor, ownerId: string, purpose: string, subjectId: string) {
      const [row] = await executor
        .select({
          total: sql<number>`coalesce(sum(${uploadSessions.expectedSize}), 0)::float8`,
          subject: sql<number>`coalesce(sum(${uploadSessions.expectedSize}) filter (where ${uploadSessions.subjectId} = ${subjectId}), 0)::float8`,
        })
        .from(uploadSessions)
        .where(and(
          eq(uploadSessions.ownerId, ownerId),
          eq(uploadSessions.purpose, purpose),
          ne(uploadSessions.status, 'completed'),
          gt(uploadSessions.expiresAt, new Date()),
        ))
      return row
    },

    async reserve(executor: DatabaseExecutor, input: ReserveUploadInput) {
      const id = nanoid()
      const [session] = await executor.insert(uploadSessions).values({
        id,
        ownerId: input.ownerId,
        purpose: input.purpose,
        subjectId: input.subjectId,
        requestId: input.requestId,
        objectKey: input.keyFor(id),
        contentType: input.contentType,
        expectedSize: input.size,
        expectedSha256: input.sha256,
        expiresAt: addHours(new Date(), SESSION_TTL_HOURS),
      }).returning()
      return session
    },

    /** Signs a write-once PUT. The store rejects wrong bytes and existing keys. */
    async createTarget(session: UploadSession) {
      if (session.status !== 'pending')
        throw createConflictError('The upload is no longer pending. Start a new upload.')
      const signingDate = new Date()
      if (isBefore(session.expiresAt, addSeconds(signingDate, 1)))
        throw new ApiError(410, 'UPLOAD_EXPIRED', 'The upload session expired')
      const target = await signWriteOnceUpload(objectStore, {
        objectKey: session.objectKey,
        contentType: session.contentType,
        contentLength: session.expectedSize,
        sha256: session.expectedSha256,
      }, { expiresAt: session.expiresAt, signingDate })
      return { uploadId: session.id, method: 'PUT' as const, url: target.url, headers: target.headers, expiresAt: session.expiresAt }
    },

    /**
     * Confirms the object has the expected size, store-validated SHA-256, and signature.
     * A missing object returns a retryable conflict. Wrong bytes remove the object and abort the session.
     */
    async verify(executor: DatabaseExecutor, session: UploadSession, options: VerifyUploadOptions = {}) {
      if (isBefore(session.expiresAt, new Date()))
        throw new ApiError(410, 'UPLOAD_EXPIRED', 'The upload session expired')

      let head
      try {
        head = await objectStore.inspectObject(session.objectKey)
      }
      catch (error) {
        if (isMissingObject(error))
          throw createConflictError('The upload has not reached storage yet')
        throw error
      }

      let problem = uploadedObjectMismatch(head, session.expectedSize, session.expectedSha256)
      if (!problem && options.signature) {
        const body = (await objectStore.getObject(session.objectKey, `bytes=0-${options.signature.length - 1}`)).Body
        const head4 = body ? Buffer.from(await body.transformToByteArray()) : Buffer.alloc(0)
        if (!head4.subarray(0, options.signature.length).equals(options.signature))
          problem = 'The uploaded file has the wrong format'
      }

      if (problem) {
        const [aborted] = await executor.update(uploadSessions)
          .set({ status: 'aborted' })
          .where(and(eq(uploadSessions.id, session.id), eq(uploadSessions.status, 'pending')))
          .returning({ id: uploadSessions.id })
        if (aborted)
          await objectStore.deleteObject(session.objectKey)
        throw new ApiError(422, 'UPLOAD_VERIFICATION_FAILED', problem)
      }
    },

    /** Marks a pending session completed. Returns false if another request already did. */
    async markCompleted(executor: DatabaseExecutor, uploadId: string) {
      const rows = await executor.update(uploadSessions)
        .set({ status: 'completed', completedAt: new Date() })
        .where(and(eq(uploadSessions.id, uploadId), eq(uploadSessions.status, 'pending')))
        .returning({ id: uploadSessions.id })
      return rows.length > 0
    },
  }
}

export type UploadSessionService = ReturnType<typeof createUploadSessionService>

/** Keep JPEG reservation, verification and completion under the same owner lock as the caller's write. */
export function createScreenshotUploads(db: Database, store: ObjectStore, options: {
  purpose: string
  maxPendingBytes: number
  keyFor: ReserveUploadInput['keyFor']
}) {
  const uploads = createUploadSessionService(store)
  const { purpose } = options

  return {
    /** Reissue a target only for a matching, still usable reservation. */
    async reserve(ownerId: string, input: Pick<ReserveUploadInput, 'requestId' | 'size' | 'sha256'>) {
      await uploads.reclaimExpired(db, purpose, ownerId)
      const { session, isNew } = await db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)
        const prior = await uploads.findByRequest(tx, ownerId, purpose, input.requestId)
        if (prior) {
          if (prior.expectedSize !== input.size || prior.expectedSha256 !== input.sha256)
            throw createConflictError('Screenshot differs from the existing reservation')
          if (prior.status === 'aborted')
            throw new ApiError(410, 'UPLOAD_EXPIRED', 'Start a new upload')
          return { session: prior, isNew: false }
        }
        const quota = await uploads.reservedBytes(tx, ownerId, purpose, input.requestId)
        if (quota.total + input.size > options.maxPendingBytes)
          throw new ApiError(429, 'UPLOAD_LIMIT', 'Too many pending screenshots')
        const session = await uploads.reserve(tx, {
          ...input,
          ownerId,
          purpose,
          subjectId: input.requestId,
          contentType: 'image/jpeg',
          keyFor: options.keyFor,
        })
        return { session, isNew: true }
      })
      const upload = session.status === 'completed' ? null : await uploads.createTarget(session)
      return { isNew, reservation: { uploadId: session.id, upload } }
    },

    /** Verify outside the transaction. A replay must not complete the original upload twice. */
    async persist<T extends { isNew: boolean }>(
      ownerId: string,
      requestId: string,
      screenshotUploadId: string | undefined,
      write: (tx: DatabaseExecutor, image?: Pick<UploadSession, 'objectKey' | 'expectedSize' | 'expectedSha256' | 'contentType'>) => Promise<T>,
    ) {
      const session = screenshotUploadId ? await uploads.findOwned(db, ownerId, screenshotUploadId) : undefined
      if (screenshotUploadId && (!session || session.purpose !== purpose || session.subjectId !== requestId || session.status === 'aborted'))
        throw createConflictError('Invalid screenshot reservation')
      if (session?.status === 'pending')
        await uploads.verify(db, session, { signature: Buffer.from([0xFF, 0xD8, 0xFF]) })

      return db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)
        const result = await write(tx, session)
        if (result.isNew && session && (!isAfter(session.expiresAt, new Date()) || !await uploads.markCompleted(tx, session.id)))
          throw createConflictError('Screenshot no longer pending')
        return result
      })
    },

    /** Retire the owner's links atomically with deletion of the referencing records. */
    async retire(ownerId: string, remove: (tx: Pick<Database, 'delete'>) => Promise<void>) {
      await db.transaction(async (tx) => {
        await uploads.abandonOwner(tx, ownerId, purpose)
        await remove(tx)
      })
    },
  }
}
