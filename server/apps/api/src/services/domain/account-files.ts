import type { AccountFileKind, SyncChangesEvent, SyncFile } from '@proj-airi/server-sdk-shared'
import type { InferOutput } from 'valibot'

import type { Database } from '../../libs/db'
import type { AccountFileRow } from '../../schemas/account-files'
import type { UploadSession } from '../../schemas/upload-sessions'
import type { ObjectStore } from '../adapters/object-store'
import type { RecordedChanges, Transaction } from './account-changes'
import type { MarketItemHome } from './market-items'
import type { UploadSessionService } from './upload-sessions'

import { Buffer } from 'node:buffer'

import { ApiError, createConflictError, createNotFoundError, createPayloadTooLargeError, createPaymentRequiredError, createTooManyRequestsError } from '@proj-airi/backend-shared/http'
import { ACCOUNT_FILE_ID_MAX_LENGTH, AccountFileKindSchema, BACKGROUND_LOCAL_ID_PREFIX, decodeAccountId, encodeAccountId } from '@proj-airi/server-sdk-shared'
import { isAfter } from 'date-fns'
import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import * as v from 'valibot'

import { accountFiles } from '../../schemas/account-files'
import { nanoid } from '../../utils/id'
import { recordChanges } from './account-changes'
import { createMarketDirectoryHome, downloadUrlOf, marketSourceOfRow } from './market-directory-home'
import { marketFileOf } from './market-items'

const PURPOSE = 'account-file'
const DOWNLOAD_EXPIRES_IN_SECONDS = 900

/** The formats that a file can have, with the leading bytes that the stored object must start with. */
const FORMATS = {
  'image/png': { extension: 'png', signature: Buffer.from([0x89, 0x50, 0x4E, 0x47]) },
  'image/jpeg': { extension: 'jpg', signature: Buffer.from([0xFF, 0xD8, 0xFF]) },
  'image/webp': { extension: 'webp', signature: Buffer.from('RIFF') },
  'image/gif': { extension: 'gif', signature: Buffer.from('GIF8') },
  // VMD has no registered media type. Its header names the format.
  'application/x-vmd': { extension: 'vmd', signature: Buffer.from('Vocaloid Motion Data') },
} as const

type FileContentType = keyof typeof FORMATS

const IMAGE_TYPES: readonly FileContentType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** The formats that each kind accepts. */
const KIND_FORMATS: Record<AccountFileKind, readonly FileContentType[]> = {
  'background': IMAGE_TYPES,
  'backdrop': IMAGE_TYPES,
  'sticker': IMAGE_TYPES,
  'mmd-motion': ['application/x-vmd'],
}

export const AccountFileIdSchema = v.pipe(v.string(), v.regex(/^[\w-]{1,128}$/))
const RevisionSchema = v.pipe(v.number(), v.integer(), v.minValue(0))
const NameSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))

export const ReserveAccountFileUploadSchema = v.pipe(
  v.object({
    id: AccountFileIdSchema,
    requestId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    kind: AccountFileKindSchema,
    name: NameSchema,
    contentType: v.picklist(Object.keys(FORMATS) as FileContentType[]),
    byteSize: v.pipe(v.number(), v.integer(), v.minValue(1)),
    // The stored and computed digests are lowercase, so an uppercase digest is lowered before the comparison.
    sha256: v.pipe(v.string(), v.toLowerCase(), v.hash(['sha256'])),
  }),
  v.check(input => KIND_FORMATS[input.kind].includes(input.contentType), 'The kind of file does not take this format'),
)

export const RenameAccountFileSchema = v.object({ name: NameSchema, revision: RevisionSchema })
export const DeleteAccountFileQuerySchema = v.object({ revision: v.pipe(v.string(), v.digits(), v.transform(Number), RevisionSchema) })

export type ReserveAccountFileUploadInput = InferOutput<typeof ReserveAccountFileUploadSchema>

export interface AccountFileLimits {
  /** The total of ready files and open uploads of one account. */
  quotaBytes: number
  /** The largest file of each kind. */
  maxFileBytes: Record<AccountFileKind, number>
}

/** The content of a background version on the market. */
const MarketBackgroundContentSchema = v.object({ url: v.string() })

/** The event that a committed write sends to the devices of its account. */
export interface AccountFilePush {
  userId: string
  event: Required<SyncChangesEvent>
}

/** The shape of the change feed. A pending file never reaches it. */
function toSyncFile(row: AccountFileRow): SyncFile {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    contentType: row.contentType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    market: marketSourceOfRow(row) ?? null,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
  }
}

function assertFileMatchesUpload(file: AccountFileRow | undefined, session: UploadSession): asserts file is AccountFileRow {
  if (!file || file.deletedAt || file.byteSize !== session.expectedSize || file.sha256 !== session.expectedSha256 || file.contentType !== session.contentType)
    throw createConflictError('The file no longer matches this upload')
  if (file.status === 'ready' && file.objectKey !== session.objectKey)
    throw createConflictError('Another upload already published this file')
}

/**
 * The file directory of an account: backgrounds, stage backdrops, stickers, and MMD motions.
 *
 * A device uploads the bytes straight to object storage, and the change feed carries the directory as the `file`
 * category. Each published, renamed, or deleted file gets a change row in the transaction of its write.
 * See `server/docs/ai/adr/2026-12-18-account-documents-and-files.md`.
 *
 * Use when:
 * - A device syncs a file that is too large for a field-sync document.
 *
 * Expects:
 * - Routes parse input with the exported schemas and pass the authenticated owner.
 * - `limits` reads the runtime config, so an operator can change the limits without a deploy.
 *
 * Returns:
 * - Upload targets, temporary download links, and the files in the shape of the change feed. Bytes never pass through the API.
 */
export function createAccountFileService(
  db: Database,
  objectStore: ObjectStore,
  uploads: UploadSessionService,
  limits: () => Promise<AccountFileLimits>,
) {
  const pushListeners = new Set<(push: AccountFilePush) => void>()

  async function findFile(executor: Pick<Database, 'select'>, ownerId: string, id: string) {
    const [row] = await executor.select().from(accountFiles).where(and(eq(accountFiles.ownerId, ownerId), eq(accountFiles.id, id)))
    return row
  }

  async function requireLiveFile(ownerId: string, id: string) {
    const row = await findFile(db, ownerId, id)
    if (!row || row.status !== 'ready' || row.deletedAt)
      throw createNotFoundError('File not found')
    return row
  }

  /** Sends a committed write to the devices of the account. A lost event loses no data: the devices read the feed. */
  function emitPush(ownerId: string, recorded: RecordedChanges, file: AccountFileRow) {
    if (recorded.cursor === recorded.fromCursor)
      return
    const push: AccountFilePush = {
      userId: ownerId,
      event: { fromCursor: recorded.fromCursor, cursor: recorded.cursor, changes: { chats: [], messages: [], files: [toSyncFile(file)] } },
    }
    for (const listener of pushListeners)
      listener(push)
  }

  /** Changes a ready file and records the change, in one transaction. Returns `undefined` when the revision is old. */
  async function writeReadyFile(ownerId: string, id: string, revision: number, set: Partial<AccountFileRow>) {
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.update(accountFiles)
        .set({ ...set, revision: sql`${accountFiles.revision} + 1`, updatedAt: new Date() })
        .where(and(eq(accountFiles.ownerId, ownerId), eq(accountFiles.id, id), eq(accountFiles.status, 'ready'), isNull(accountFiles.deletedAt), eq(accountFiles.revision, revision)))
        .returning()
      if (!row)
        return undefined
      return { row, recorded: await recordChanges(tx, ownerId, [{ category: 'file', entityId: id }]) }
    })
    if (!result) {
      await requireLiveFile(ownerId, id)
      throw createConflictError('The file changed on another device')
    }
    emitPush(ownerId, result.recorded, result.row)
    return result.row
  }

  return {
    /** Calls `listener` after each committed write that the change feed records. */
    onSyncPush(listener: (push: AccountFilePush) => void) {
      pushListeners.add(listener)
      return () => pushListeners.delete(listener)
    },

    /**
     * Where a market background goes in the account: one ready `background` file whose bytes stay on the market. A
     * newer version replaces the file and keeps the name that the user gave.
     */
    marketHome(): MarketItemHome {
      return createMarketDirectoryHome(db, {
        table: accountFiles,
        category: 'file',
        lockAccount: (tx, ownerId) => uploads.lockOwner(tx, ownerId),
        emit: emitPush,
        // A device finds a background under its local id, and the id of its account file encodes that local id.
        newRowId: () => {
          const id = encodeAccountId(`${BACKGROUND_LOCAL_ID_PREFIX}${nanoid()}`, ACCOUNT_FILE_ID_MAX_LENGTH)
          if (!id)
            throw new Error('A background id is longer than an account file id can be')
          return id
        },
        referenceOf: id => decodeAccountId(id),
        prepare: (acquisition) => {
          const content = v.safeParse(MarketBackgroundContentSchema, acquisition.content)
          if (!content.success || !acquisition.title)
            return undefined
          const file = marketFileOf(acquisition, content.output.url)
          if (!file || !(KIND_FORMATS.background as readonly string[]).includes(file.contentType))
            return undefined
          const title = acquisition.title
          const values = {
            kind: 'background' as const,
            contentType: file.contentType,
            byteSize: file.byteSize,
            sha256: file.sha256.toLowerCase(),
            objectKey: null,
            status: 'ready' as const,
            marketFileUrl: file.url,
          }
          return async (tx, ownerId, id, current, source) => {
            if (current) {
              const [row] = await tx.update(accountFiles)
                .set({ ...values, ...source, revision: sql`${accountFiles.revision} + 1`, updatedAt: new Date() })
                .where(and(eq(accountFiles.ownerId, ownerId), eq(accountFiles.id, id)))
                .returning()
              return row
            }
            const [row] = await tx.insert(accountFiles)
              .values({ id, ownerId, name: title, ...values, ...source, revision: 1 })
              .returning()
            return row
          }
        },
      })
    },

    /** Reserves quota and signs an upload. Returns `upload: null` when the same bytes are already stored. */
    async reserveUpload(ownerId: string, input: ReserveAccountFileUploadInput) {
      const { quotaBytes, maxFileBytes } = await limits()
      if (input.byteSize > maxFileBytes[input.kind])
        throw createPayloadTooLargeError('The file is too large', 'ACCOUNT_FILE_TOO_LARGE')

      const format = FORMATS[input.contentType]
      const session = await db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)

        const current = await findFile(tx, ownerId, input.id)
        const replay = await uploads.findByRequest(tx, ownerId, PURPOSE, input.requestId)
        if (replay) {
          if (replay.subjectId !== input.id || replay.expectedSha256 !== input.sha256 || replay.expectedSize !== input.byteSize || replay.contentType !== input.contentType)
            throw createConflictError('The request id was used for a different upload')
          if (replay.status === 'pending')
            assertFileMatchesUpload(current, replay)
          return replay
        }

        if (current?.deletedAt)
          throw createConflictError('The file was deleted. Add it again with a new id.')
        if (current?.status === 'ready') {
          if (current.sha256 === input.sha256)
            return null
          throw createConflictError('A different file already uses this id. Add it with a new id.')
        }

        const [{ ready }] = await tx
          .select({ ready: sql<number>`coalesce(sum(${accountFiles.byteSize}), 0)::float8` })
          .from(accountFiles)
          // A file from the market keeps its bytes on the market, so only files in object storage count.
          .where(and(eq(accountFiles.ownerId, ownerId), eq(accountFiles.status, 'ready'), isNull(accountFiles.deletedAt), isNotNull(accountFiles.objectKey), ne(accountFiles.id, input.id)))
        const reserved = await uploads.reservedBytes(tx, ownerId, PURPOSE, input.id)
        const required = ready + reserved.total + input.byteSize
        if (required - reserved.subject > quotaBytes)
          throw createPaymentRequiredError('The file storage quota is full', { code: 'ACCOUNT_FILE_QUOTA_EXCEEDED' })
        // Keep every signed target charged until it expires. Only the retry needs to wait.
        if (required > quotaBytes)
          throw createTooManyRequestsError('Wait for earlier uploads of this file to expire before retrying.')

        await tx.insert(accountFiles).values({
          id: input.id,
          ownerId,
          kind: input.kind,
          name: input.name,
          contentType: input.contentType,
          byteSize: input.byteSize,
          sha256: input.sha256,
        }).onConflictDoUpdate({
          target: [accountFiles.ownerId, accountFiles.id],
          set: { kind: input.kind, name: input.name, contentType: input.contentType, byteSize: input.byteSize, sha256: input.sha256, updatedAt: new Date() },
        })

        return uploads.reserve(tx, {
          ownerId,
          purpose: PURPOSE,
          subjectId: input.id,
          requestId: input.requestId,
          contentType: input.contentType,
          size: input.byteSize,
          sha256: input.sha256,
          keyFor: uploadId => `account-files/${ownerId}/${input.id}/${uploadId}/original.${format.extension}`,
        })
      })

      if (!session || session.status === 'completed')
        return { upload: null }
      return { upload: await uploads.createTarget(session) }
    },

    /** Verifies the stored bytes and publishes the file to the change feed. Safe to call again after success. */
    async completeUpload(ownerId: string, uploadId: string): Promise<SyncFile> {
      const session = await uploads.findOwned(db, ownerId, uploadId)
      if (!session || session.purpose !== PURPOSE)
        throw createNotFoundError('Upload not found')

      const file = await findFile(db, ownerId, session.subjectId)
      if (!file)
        throw createNotFoundError('File not found')
      if (session.status === 'completed')
        return toSyncFile(file)
      if (session.status === 'aborted')
        throw createConflictError('The upload was aborted. Start a new upload.')

      assertFileMatchesUpload(file, session)
      await uploads.verify(db, session, { signature: FORMATS[file.contentType as FileContentType].signature })

      const result = await db.transaction(async (tx) => {
        await uploads.lockOwner(tx, ownerId)
        const current = await findFile(tx, ownerId, session.subjectId)
        assertFileMatchesUpload(current, session)
        const liveSession = await uploads.findOwned(tx, ownerId, session.id)
        if (liveSession?.status === 'completed')
          return { row: current, recorded: undefined }
        if (liveSession?.status !== 'pending')
          throw createConflictError('The upload is no longer valid')
        if (!isAfter(liveSession.expiresAt, new Date()))
          throw new ApiError(410, 'UPLOAD_EXPIRED', 'The upload session expired')
        if (!await uploads.markCompleted(tx, session.id))
          throw createConflictError('The upload is no longer valid')

        const [published] = await tx.update(accountFiles)
          .set({ status: 'ready', objectKey: session.objectKey, revision: sql`${accountFiles.revision} + 1`, updatedAt: new Date() })
          .where(and(eq(accountFiles.ownerId, ownerId), eq(accountFiles.id, session.subjectId)))
          .returning()
        return { row: published, recorded: await recordChanges(tx, ownerId, [{ category: 'file', entityId: published.id }]) }
      })
      if (result.recorded)
        emitPush(ownerId, result.recorded, result.row)
      return toSyncFile(result.row)
    },

    async createDownload(ownerId: string, id: string) {
      const row = await requireLiveFile(ownerId, id)
      return {
        url: await downloadUrlOf(objectStore, row.objectKey, row.marketFileUrl),
        expiresInSeconds: DOWNLOAD_EXPIRES_IN_SECONDS,
        byteSize: row.byteSize,
        sha256: row.sha256,
      }
    },

    async rename(ownerId: string, id: string, name: string, revision: number): Promise<SyncFile> {
      return toSyncFile(await writeReadyFile(ownerId, id, revision, { name }))
    },

    /**
     * Writes a deletion marker. The object stays until an external cleanup removes it,
     * after outstanding signed URLs expire.
     */
    async remove(ownerId: string, id: string, revision: number) {
      await writeReadyFile(ownerId, id, revision, { deletedAt: new Date() })
    },

    /**
     * The ready files with these ids in the shape of the change feed, deleted files too.
     * The feed calls it inside its own transaction, so the files match the change rows that it read.
     */
    async readSyncFiles(tx: Transaction, ownerId: string, ids: string[]): Promise<SyncFile[]> {
      if (ids.length === 0)
        return []
      const rows = await tx.select()
        .from(accountFiles)
        .where(and(eq(accountFiles.ownerId, ownerId), inArray(accountFiles.id, ids), eq(accountFiles.status, 'ready')))
      return rows.map(toSyncFile)
    },

    /**
     * Marks each file of a deleted account as deleted, the same as after a deletion by the user. The objects stay
     * until an external cleanup removes them. A retry finds no live file and changes nothing.
     */
    async deleteAllForUser(ownerId: string) {
      const now = new Date()
      await db.update(accountFiles)
        .set({ deletedAt: now, updatedAt: now, revision: sql`${accountFiles.revision} + 1` })
        .where(and(eq(accountFiles.ownerId, ownerId), isNull(accountFiles.deletedAt)))
    },
  }
}

export type AccountFileService = ReturnType<typeof createAccountFileService>
