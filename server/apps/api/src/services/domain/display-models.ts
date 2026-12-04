import type { SyncChangesEvent, SyncDisplayModel } from '@proj-airi/server-sdk-shared'
import type { InferOutput } from 'valibot'

import type { Database } from '../../libs/db'
import type { DisplayModelRow } from '../../schemas/display-models'
import type { UploadSession } from '../../schemas/upload-sessions'
import type { ObjectStore } from '../adapters/object-store'
import type { RecordedChanges, Transaction } from './account-changes'
import type { MarketItemHome } from './market-items'
import type { UploadSessionService } from './upload-sessions'

import { Buffer } from 'node:buffer'

import { ApiError, createBadRequestError, createConflictError, createNotFoundError, createPayloadTooLargeError, createPaymentRequiredError, createTooManyRequestsError } from '@proj-airi/backend-shared/http'
import { ImageThumbnailSchema } from '@proj-airi/server-sdk-shared/v2'
import { isAfter } from 'date-fns'
import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import * as v from 'valibot'

import { accountChanges } from '../../schemas/account-changes'
import { displayModels } from '../../schemas/display-models'
import { recordChanges } from './account-changes'
import { createMarketDirectoryHome, downloadUrlOf, marketSourceOfRow } from './market-directory-home'
import { marketFileOf } from './market-items'

const PURPOSE = 'display-model'
const PREVIEW_PURPOSE = 'display-model-preview'
const DOWNLOAD_EXPIRES_IN_SECONDS = 900

const FORMATS = {
  'live2d-zip': { extension: 'zip', contentType: 'application/zip', signature: Buffer.from([0x50, 0x4B, 0x03, 0x04]) },
  'vrm': { extension: 'vrm', contentType: 'model/gltf-binary', signature: Buffer.from('glTF') },
} as const

/** The formats of a preview image, with the leading bytes that the stored object must start with. */
const PREVIEW_FORMATS = {
  'image/png': { extension: 'png', signature: Buffer.from([0x89, 0x50, 0x4E, 0x47]) },
  'image/jpeg': { extension: 'jpg', signature: Buffer.from([0xFF, 0xD8, 0xFF]) },
  'image/webp': { extension: 'webp', signature: Buffer.from('RIFF') },
} as const

export const DisplayModelIdSchema = v.pipe(v.string(), v.regex(/^[\w-]{1,128}$/), v.check(id => !id.startsWith('preset-'), 'Preset ids are reserved'))
const RevisionSchema = v.pipe(v.number(), v.integer(), v.minValue(0))
const NameSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))

export const ReserveDisplayModelUploadSchema = v.object({
  id: DisplayModelIdSchema,
  requestId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  format: v.picklist(['live2d-zip', 'vrm']),
  name: NameSchema,
  originalFilename: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  byteSize: v.pipe(v.number(), v.integer(), v.minValue(1)),
  // The stored and computed digests are lowercase, so an uppercase digest is lowered before the comparison.
  sha256: v.pipe(v.string(), v.toLowerCase(), v.hash(['sha256'])),
})

export const RenameDisplayModelSchema = v.object({ name: NameSchema, revision: RevisionSchema })

export const ReserveDisplayModelPreviewSchema = v.object({
  requestId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  contentType: v.picklist(Object.keys(PREVIEW_FORMATS) as (keyof typeof PREVIEW_FORMATS)[]),
  byteSize: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256: v.pipe(v.string(), v.toLowerCase(), v.hash(['sha256'])),
})

export const CompleteDisplayModelPreviewSchema = v.object({ thumbnail: v.optional(ImageThumbnailSchema) })
export const DeleteDisplayModelQuerySchema = v.object({ revision: v.pipe(v.string(), v.digits(), v.transform(Number), RevisionSchema) })

export type ReserveDisplayModelUploadInput = InferOutput<typeof ReserveDisplayModelUploadSchema>
export type ReserveDisplayModelPreviewInput = InferOutput<typeof ReserveDisplayModelPreviewSchema>
export type CompleteDisplayModelPreviewInput = InferOutput<typeof CompleteDisplayModelPreviewSchema>

/** The default of the runtime config entry `DISPLAY_MODEL_PREVIEW_MAX_BYTES`. */
export const DEFAULT_DISPLAY_MODEL_PREVIEW_MAX_BYTES = 256 * 1024

export interface DisplayModelLimits {
  /** Largest accepted original file. */
  maxFileBytes: number
  /** Largest total of live models and pending uploads per account. */
  quotaBytes: number
}

export const DEFAULT_DISPLAY_MODEL_LIMITS: DisplayModelLimits = {
  maxFileBytes: 512 * 1024 * 1024,
  quotaBytes: 2 * 1024 * 1024 * 1024,
}

/** The content of a model version on the market. */
const MarketModelContentSchema = v.object({ format: v.picklist(['live2d-zip', 'vrm']), url: v.string() })

/** The market source that clients read, with the market cover. */
function publicMarket(row: DisplayModelRow) {
  const source = marketSourceOfRow(row)
  return source ? { ...source, coverUrl: row.marketCoverUrl } : null
}

/** The preview metadata that clients read. The object key stays on the server. */
function publicPreview(row: DisplayModelRow) {
  if (!row.previewSha256 || row.previewByteSize === null)
    return null
  // The column is JSON from the database. A broken value drops the placeholder, not the preview.
  const thumbnail = v.safeParse(ImageThumbnailSchema, row.previewThumbnail)
  return { sha256: row.previewSha256, byteSize: row.previewByteSize, thumbnail: thumbnail.success ? thumbnail.output : undefined }
}

function publicModel(row: DisplayModelRow) {
  return {
    id: row.id,
    format: row.format,
    name: row.name,
    originalFilename: row.originalFilename,
    byteSize: row.byteSize,
    sha256: row.sha256,
    preview: publicPreview(row),
    market: publicMarket(row),
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  }
}

/** The shape of the change feed. A pending upload never reaches it. */
function toSyncModel(row: DisplayModelRow): SyncDisplayModel {
  return {
    id: row.id,
    format: row.format,
    name: row.name,
    originalFilename: row.originalFilename,
    byteSize: row.byteSize,
    sha256: row.sha256,
    preview: publicPreview(row),
    market: publicMarket(row),
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
  }
}

/** The event that a committed write sends to the devices of its account. */
export interface DisplayModelPush {
  userId: string
  event: Required<SyncChangesEvent>
}

function assertModelMatchesUpload(model: DisplayModelRow | undefined, session: UploadSession): asserts model is DisplayModelRow {
  if (!model || model.deletedAt || model.byteSize !== session.expectedSize || model.sha256 !== session.expectedSha256 || FORMATS[model.format].contentType !== session.contentType)
    throw createConflictError('The model no longer matches this upload')
  if (model.status === 'ready' && model.objectKey !== session.objectKey)
    throw createConflictError('Another upload already published this model')
}

/**
 * Private per-account directory of imported display models.
 *
 * Use when:
 * - Clients sync Live2D ZIP and VRM originals between devices.
 *
 * Expects:
 * - Routes parse input with the exported schemas and pass the authenticated owner.
 *
 * - `previewMaxBytes` reads the runtime config, so an operator can change the limit without a deploy.
 *
 * Returns:
 * - Metadata, upload targets, and temporary download URLs. Bytes never pass through the API: the model and its preview
 *   image both live in object storage.
 */
export function createDisplayModelService(
  db: Database,
  objectStore: ObjectStore,
  uploads: UploadSessionService,
  limits: DisplayModelLimits = DEFAULT_DISPLAY_MODEL_LIMITS,
  previewMaxBytes: () => Promise<number> = async () => DEFAULT_DISPLAY_MODEL_PREVIEW_MAX_BYTES,
) {
  const pushListeners = new Set<(push: DisplayModelPush) => void>()

  /** Sends a committed write to the devices of the account. A lost event loses no data: the devices read the feed. */
  function emitPush(ownerId: string, recorded: RecordedChanges, row: DisplayModelRow) {
    if (recorded.cursor === recorded.fromCursor)
      return
    const push: DisplayModelPush = {
      userId: ownerId,
      event: { fromCursor: recorded.fromCursor, cursor: recorded.cursor, changes: { chats: [], messages: [], displayModels: [toSyncModel(row)] } },
    }
    for (const listener of pushListeners)
      listener(push)
  }

  /** Changes a ready model and records the change, in one transaction. Returns `undefined` when the revision is old. */
  async function writeReadyModel(ownerId: string, id: string, revision: number, set: Partial<DisplayModelRow>) {
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.update(displayModels)
        .set({ ...set, revision: sql`${displayModels.revision} + 1`, updatedAt: new Date() })
        .where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, id), eq(displayModels.status, 'ready'), isNull(displayModels.deletedAt), eq(displayModels.revision, revision)))
        .returning()
      if (!row)
        return undefined
      return { row, recorded: await recordChanges(tx, ownerId, [{ category: 'display-model', entityId: id }]) }
    })
    if (!result) {
      await requireLiveModel(ownerId, id)
      throw createConflictError('The display model changed on another device')
    }
    emitPush(ownerId, result.recorded, result.row)
    return result.row
  }

  async function findModel(ownerId: string, id: string) {
    const [row] = await db.select().from(displayModels).where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, id)))
    return row
  }

  async function requireLiveModel(ownerId: string, id: string) {
    const row = await findModel(ownerId, id)
    if (!row || row.status !== 'ready' || row.deletedAt)
      throw createNotFoundError('Display model not found')
    return row
  }

  return {
    /** Calls `listener` after each committed write that the change feed records. */
    onSyncPush(listener: (push: DisplayModelPush) => void) {
      pushListeners.add(listener)
      return () => pushListeners.delete(listener)
    },

    /**
     * Where a market model goes in the account: one ready model whose file and cover stay on the market. A newer
     * version replaces the file and keeps the name that the user gave.
     */
    marketHome(): MarketItemHome {
      return createMarketDirectoryHome(db, {
        table: displayModels,
        category: 'display-model',
        lockAccount: (tx, ownerId) => uploads.lockOwner(tx, ownerId),
        emit: emitPush,
        prepare: (acquisition) => {
          const content = v.safeParse(MarketModelContentSchema, acquisition.content)
          if (!content.success || !acquisition.title)
            return undefined
          const file = marketFileOf(acquisition, content.output.url)
          if (!file || (file.format !== undefined && file.format !== content.output.format))
            return undefined
          const { format } = content.output
          const title = acquisition.title
          const cover = acquisition.coverUrl ? marketFileOf(acquisition, acquisition.coverUrl) : undefined
          const values = {
            format,
            originalFilename: `${title}.${FORMATS[format].extension}`,
            byteSize: file.byteSize,
            sha256: file.sha256.toLowerCase(),
            objectKey: null,
            status: 'ready' as const,
            marketFileUrl: file.url,
            marketCoverUrl: acquisition.coverUrl ?? null,
            // The cover is the preview. Its checksum lets a device keep the image that it already has.
            previewObjectKey: null,
            previewSha256: cover?.sha256.toLowerCase() ?? null,
            previewByteSize: cover?.byteSize ?? null,
            previewThumbnail: null,
          }
          return async (tx, ownerId, id, current, source) => {
            if (current) {
              const [row] = await tx.update(displayModels)
                .set({ ...values, ...source, revision: sql`${displayModels.revision} + 1`, updatedAt: new Date() })
                .where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, id)))
                .returning()
              return row
            }
            const [row] = await tx.insert(displayModels)
              .values({ id, ownerId, name: title, ...values, ...source, revision: 1 })
              .returning()
            return row
          }
        },
      })
    },

    /** Lists ready models and deletion markers. Pending uploads stay hidden from other devices. */
    async list(ownerId: string) {
      const rows = await db.select().from(displayModels).where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.status, 'ready')))
      return rows.map(publicModel)
    },

    /**
     * Reserves quota and signs an upload. Returns `upload: null` when the account already stores
     * the same bytes, under this id or another one. The model is then ready at once.
     */
    async reserveUpload(ownerId: string, input: ReserveDisplayModelUploadInput) {
      if (input.byteSize > limits.maxFileBytes)
        throw createPayloadTooLargeError('The model file is too large', 'DISPLAY_MODEL_TOO_LARGE')

      const format = FORMATS[input.format]
      const session = await db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)

        const [current] = await tx.select().from(displayModels).where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, input.id)))
        const replay = await uploads.findByRequest(tx, ownerId, PURPOSE, input.requestId)
        if (replay) {
          if (replay.subjectId !== input.id || replay.expectedSha256 !== input.sha256 || replay.expectedSize !== input.byteSize || replay.contentType !== format.contentType)
            throw createConflictError('The request id was used for a different upload')
          if (replay.status === 'pending')
            assertModelMatchesUpload(current, replay)
          return replay
        }

        if (current?.deletedAt)
          throw createConflictError('The display model was deleted. Import it again as a new model.')
        if (current?.status === 'ready') {
          if (current.sha256 === input.sha256)
            return null
          throw createConflictError('A different model already uses this id. Replace it with a new model id.')
        }

        const fields = { format: input.format, name: input.name, originalFilename: input.originalFilename, byteSize: input.byteSize, sha256: input.sha256 }

        // Only a model of the same account can match. A digest alone does not prove that
        // the caller has the bytes, so a match across accounts would hand out the file of another user.
        const [stored] = await tx.select({ objectKey: displayModels.objectKey }).from(displayModels).where(and(
          eq(displayModels.ownerId, ownerId),
          eq(displayModels.status, 'ready'),
          isNull(displayModels.deletedAt),
          eq(displayModels.format, input.format),
          eq(displayModels.byteSize, input.byteSize),
          eq(displayModels.sha256, input.sha256),
          // A model from the market has no object of the account to share.
          isNotNull(displayModels.objectKey),
        )).limit(1)
        if (stored?.objectKey) {
          // Ready bytes never change, so the new model refers to the verified object instead of a second copy.
          const [published] = await tx.insert(displayModels).values({ id: input.id, ownerId, ...fields, status: 'ready', objectKey: stored.objectKey, revision: 1 }).onConflictDoUpdate({
            target: [displayModels.ownerId, displayModels.id],
            set: { ...fields, status: 'ready', objectKey: stored.objectKey, revision: sql`${displayModels.revision} + 1`, updatedAt: new Date() },
          }).returning()
          // The model is published here, not in `completeUpload`, so the change feed and the push happen here too.
          return { row: published, recorded: await recordChanges(tx, ownerId, [{ category: 'display-model', entityId: published.id }]) }
        }

        // Models that share an object use its bytes once.
        const liveObjects = tx
          .selectDistinct({ objectKey: displayModels.objectKey, byteSize: displayModels.byteSize })
          .from(displayModels)
          // A model from the market keeps its bytes on the market, so only models in object storage count.
          .where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.status, 'ready'), isNull(displayModels.deletedAt), isNotNull(displayModels.objectKey), ne(displayModels.id, input.id)))
          .as('live_objects')
        const [{ ready }] = await tx
          .select({ ready: sql<number>`coalesce(sum(${liveObjects.byteSize}), 0)::float8` })
          .from(liveObjects)
        const reserved = await uploads.reservedBytes(tx, ownerId, PURPOSE, input.id)
        const required = ready + reserved.total + input.byteSize
        if (required - reserved.subject > limits.quotaBytes)
          throw createPaymentRequiredError('The display model storage quota is full', { code: 'DISPLAY_MODEL_QUOTA_EXCEEDED' })
        // Keep every signed target charged until it expires. Only the retry needs to wait.
        if (required > limits.quotaBytes)
          throw createTooManyRequestsError('Wait for earlier uploads of this model to expire before retrying.')

        await tx.insert(displayModels).values({ id: input.id, ownerId, ...fields }).onConflictDoUpdate({
          target: [displayModels.ownerId, displayModels.id],
          set: { ...fields, updatedAt: new Date() },
        })

        return uploads.reserve(tx, {
          ownerId,
          purpose: PURPOSE,
          subjectId: input.id,
          requestId: input.requestId,
          contentType: format.contentType,
          size: input.byteSize,
          sha256: input.sha256,
          keyFor: uploadId => `display-models/${ownerId}/${input.id}/${uploadId}/original.${format.extension}`,
        })
      })

      if (session && 'recorded' in session) {
        emitPush(ownerId, session.recorded, session.row)
        return { upload: null }
      }
      if (!session || session.status === 'completed')
        return { upload: null }
      return { upload: await uploads.createTarget(session) }
    },

    /** Verifies the stored bytes and publishes the model. Safe to call again after success. */
    async completeUpload(ownerId: string, uploadId: string) {
      const session = await uploads.findOwned(db, ownerId, uploadId)
      if (!session || session.purpose !== PURPOSE)
        throw createNotFoundError('Upload not found')

      const model = await findModel(ownerId, session.subjectId)
      if (!model)
        throw createNotFoundError('Display model not found')
      if (session.status === 'completed')
        return publicModel(model)
      if (session.status === 'aborted')
        throw createConflictError('The upload was aborted. Start a new upload.')

      assertModelMatchesUpload(model, session)
      await uploads.verify(db, session, { signature: FORMATS[model.format].signature })

      const result = await db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)
        const [current] = await tx.select().from(displayModels).where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, session.subjectId)))
        assertModelMatchesUpload(current, session)
        const liveSession = await uploads.findOwned(tx, ownerId, session.id)
        if (liveSession?.status === 'completed')
          return { row: current, recorded: undefined }
        if (liveSession?.status !== 'pending')
          throw createConflictError('The upload is no longer valid')
        if (!isAfter(liveSession.expiresAt, new Date()))
          throw new ApiError(410, 'UPLOAD_EXPIRED', 'The upload session expired')
        if (!await uploads.markCompleted(tx, session.id))
          throw createConflictError('The upload is no longer valid')

        const [published] = await tx.update(displayModels)
          .set({ status: 'ready', objectKey: session.objectKey, revision: sql`${displayModels.revision} + 1`, updatedAt: new Date() })
          .where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, session.subjectId)))
          .returning()
        return { row: published, recorded: await recordChanges(tx, ownerId, [{ category: 'display-model', entityId: published.id }]) }
      })
      if (result.recorded)
        emitPush(ownerId, result.recorded, result.row)
      return publicModel(result.row)
    },

    async createDownload(ownerId: string, id: string) {
      const row = await requireLiveModel(ownerId, id)
      return {
        url: await downloadUrlOf(objectStore, row.objectKey, row.marketFileUrl),
        expiresInSeconds: DOWNLOAD_EXPIRES_IN_SECONDS,
        byteSize: row.byteSize,
        sha256: row.sha256,
      }
    },

    /**
     * Signs the upload of the preview image. Returns `upload: null` when the model already has these bytes.
     * A model keeps its first preview, so another preview gets 409.
     */
    async reservePreview(ownerId: string, id: string, input: ReserveDisplayModelPreviewInput) {
      if (input.byteSize > await previewMaxBytes())
        throw createPayloadTooLargeError('The preview image is too large', 'DISPLAY_MODEL_PREVIEW_TOO_LARGE')
      const model = await requireLiveModel(ownerId, id)
      if (model.previewSha256 === input.sha256)
        return { upload: null }
      if (model.previewSha256)
        throw createConflictError('The model already has a preview')

      const format = PREVIEW_FORMATS[input.contentType]
      const session = await db.transaction(async (tx) => {
        const replay = await uploads.findByRequest(tx, ownerId, PREVIEW_PURPOSE, input.requestId)
        if (replay) {
          if (replay.subjectId !== id || replay.expectedSha256 !== input.sha256 || replay.expectedSize !== input.byteSize || replay.contentType !== input.contentType)
            throw createConflictError('The request id was used for a different upload')
          return replay
        }
        return uploads.reserve(tx, {
          ownerId,
          purpose: PREVIEW_PURPOSE,
          subjectId: id,
          requestId: input.requestId,
          contentType: input.contentType,
          size: input.byteSize,
          sha256: input.sha256,
          keyFor: uploadId => `display-models/${ownerId}/${id}/${uploadId}/preview.${format.extension}`,
        })
      })
      if (session.status === 'completed')
        return { upload: null }
      return { upload: await uploads.createTarget(session) }
    },

    /** Verifies the stored preview and publishes it on the model. Safe to call again after success. */
    async completePreview(ownerId: string, id: string, uploadId: string, input: CompleteDisplayModelPreviewInput) {
      const session = await uploads.findOwned(db, ownerId, uploadId)
      if (!session || session.purpose !== PREVIEW_PURPOSE || session.subjectId !== id)
        throw createNotFoundError('Upload not found')
      const model = await requireLiveModel(ownerId, id)
      if (model.previewSha256 === session.expectedSha256)
        return publicModel(model)
      if (model.previewSha256)
        throw createConflictError('The model already has a preview')
      if (session.status !== 'pending')
        throw createConflictError('The upload is no longer valid')

      const contentType = session.contentType as keyof typeof PREVIEW_FORMATS
      await uploads.verify(db, session, { signature: PREVIEW_FORMATS[contentType].signature })

      const result = await db.transaction(async (tx) => {
        const liveSession = await uploads.findOwned(tx, ownerId, session.id)
        if (liveSession?.status !== 'pending')
          throw createConflictError('The upload is no longer valid')
        if (!isAfter(liveSession.expiresAt, new Date()))
          throw new ApiError(410, 'UPLOAD_EXPIRED', 'The upload session expired')
        if (!await uploads.markCompleted(tx, session.id))
          throw createConflictError('The upload is no longer valid')

        const [row] = await tx.update(displayModels)
          .set({
            previewObjectKey: session.objectKey,
            previewSha256: session.expectedSha256,
            previewByteSize: session.expectedSize,
            previewThumbnail: input.thumbnail ?? null,
            revision: sql`${displayModels.revision} + 1`,
            updatedAt: new Date(),
          })
          // Two devices can race. The first preview wins.
          .where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.id, id), eq(displayModels.status, 'ready'), isNull(displayModels.deletedAt), isNull(displayModels.previewSha256)))
          .returning()
        if (!row)
          throw createConflictError('The model already has a preview')
        return { row, recorded: await recordChanges(tx, ownerId, [{ category: 'display-model', entityId: id }]) }
      })
      emitPush(ownerId, result.recorded, result.row)
      return publicModel(result.row)
    },

    async createPreviewDownload(ownerId: string, id: string) {
      const row = await requireLiveModel(ownerId, id)
      if (!row.previewSha256 || row.previewByteSize === null)
        throw createNotFoundError('The model has no preview')
      return {
        url: await downloadUrlOf(objectStore, row.previewObjectKey, row.marketCoverUrl),
        expiresInSeconds: DOWNLOAD_EXPIRES_IN_SECONDS,
        byteSize: row.previewByteSize,
        sha256: row.previewSha256,
      }
    },

    async rename(ownerId: string, id: string, name: string, revision: number) {
      return publicModel(await writeReadyModel(ownerId, id, revision, { name }))
    },

    /**
     * Writes a deletion marker. The object stays until an external cleanup removes it,
     * after outstanding signed URLs expire. Other models of the account can refer to the same object,
     * so the cleanup must keep an object while a live model has its key.
     */
    async remove(ownerId: string, id: string, revision: number) {
      await writeReadyModel(ownerId, id, revision, { deletedAt: new Date() })
    },

    /**
     * The ready models with these ids in the shape of the change feed, deleted models too.
     * The feed calls it inside its own transaction, so the models match the change rows that it read.
     */
    async readSyncModels(tx: Transaction, ownerId: string, ids: string[]): Promise<SyncDisplayModel[]> {
      if (ids.length === 0)
        return []
      const rows = await tx.select()
        .from(displayModels)
        .where(and(eq(displayModels.ownerId, ownerId), inArray(displayModels.id, ids), eq(displayModels.status, 'ready')))
      return rows.map(toSyncModel)
    },

    /** Gives each ready model from before the change feed its change row. */
    async backfillChanges(tx: Transaction, ownerId: string) {
      const rows = await tx.select({ id: displayModels.id })
        .from(displayModels)
        .leftJoin(accountChanges, and(
          eq(accountChanges.ownerId, displayModels.ownerId),
          eq(accountChanges.category, 'display-model'),
          eq(accountChanges.entityId, displayModels.id),
        ))
        .where(and(eq(displayModels.ownerId, ownerId), eq(displayModels.status, 'ready'), isNull(accountChanges.seq)))
      if (rows.length > 0)
        await recordChanges(tx, ownerId, rows.map(row => ({ category: 'display-model', entityId: row.id })))
    },
  }
}

export type DisplayModelService = ReturnType<typeof createDisplayModelService>

export function parseDisplayModelInput<TOutput>(schema: v.BaseSchema<unknown, TOutput, v.BaseIssue<unknown>>, input: unknown) {
  const result = v.safeParse(schema, input)
  if (!result.success)
    throw createBadRequestError('Invalid Request', 'INVALID_REQUEST', result.issues)
  return result.output
}
