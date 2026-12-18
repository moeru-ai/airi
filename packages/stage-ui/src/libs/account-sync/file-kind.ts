import type { AccountFileKind, SyncChangeSet, SyncFile } from '@proj-airi/server-sdk-shared/v2'

import type { DownloadSource, UploadTarget } from '../file-transfer/transfer'
import type { SyncKind, SyncPushResult, SyncRefusalReason, SyncRefusedItem, SyncRunContext } from './engine'
import type { AccountFileClient } from './file-client'

import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'

import { TransferRequestError } from '../file-transfer/request-error'
import { downloadVerified, putToTarget, sha256Hex } from '../file-transfer/transfer'
import { decodeAccountId, encodeAccountId } from './account-ids'
import { AccountSyncRequestError } from './client'

/** The id of an account file has at most this many characters. */
const ACCOUNT_FILE_ID_MAX_LENGTH = 128

/**
 * The account file id of a local file. See {@link encodeAccountId}. A reference to the local id, for example the active
 * background of a card, names the same file on each device.
 *
 * @returns `undefined` when the id is too long for the account.
 */
export function encodeAccountFileId(localId: string): string | undefined {
  return encodeAccountId(localId, ACCOUNT_FILE_ID_MAX_LENGTH)
}

/** The local id of an account file id, or `undefined` for an id that no local id makes. */
export function decodeAccountFileId(fileId: string): string | undefined {
  return decodeAccountId(fileId)
}

/** What the device knows of one file of the account, as the feed or a write of this device gave it. */
export interface AccountFileRecord {
  kind: AccountFileKind
  localId: string
  revision: number
  /** The name that the account holds. A local name that differs is a rename that waits. */
  name: string
  /**
   * The metadata that the account holds. Local metadata that differs is a change that waits.
   * A record from before the field has none, so it reads as `null`.
   */
  metadata?: Record<string, unknown> | null
  sha256: string
}

/** The upload of a file that started and did not end. A retry sends the same request id. */
export interface AccountFileUploadRecord {
  requestId: string
  sha256: string
}

/** What the device knows of the file directory of one account. */
export interface AccountFileDirectory {
  /** By account file id. */
  files: Record<string, AccountFileRecord>
  /** By account file id. */
  uploads: Record<string, AccountFileUploadRecord>
}

/** A file that the user deleted on this device. Only these records send a deletion. */
export interface AccountFileDeletion {
  kind: AccountFileKind
  localId: string
}

/** Where the directory of each account and the deletion records are stored. */
export interface AccountFileStore {
  getDirectory: (accountId: string) => Promise<AccountFileDirectory>
  /** Reads, changes, and writes the directory as one step. */
  updateDirectory: (accountId: string, change: (directory: AccountFileDirectory) => AccountFileDirectory) => Promise<void>
  clearDirectory: (accountId: string) => Promise<void>
  listDeletions: () => Promise<AccountFileDeletion[]>
  removeDeletion: (deletion: AccountFileDeletion) => Promise<void>
}

/** One local file that can sync. */
export interface AccountFileLocalEntry {
  localId: string
  name: string
  /** The bytes, or `undefined` when the device has only the directory entry of a file of the account. */
  readBytes: () => Promise<Blob | undefined>
  /** The media type to send. Without it, the type of the bytes. */
  contentType?: string
  /**
   * Data that the bytes and the name cannot hold, for example the emotions of a sticker. The account stores it as
   * opaque JSON of at most 4 KiB, and `applyRemote` reads it back on another device. Without it, the file has none.
   */
  metadata?: Record<string, unknown>
}

/**
 * The local store of one kind of file. The owner of the store writes it, and the sync only calls these functions.
 *
 * Use when:
 * - A kind of the account file directory has local files.
 *
 * Expects:
 * - `list` returns only the files that may go to `accountId`: a file that came from another account stays out.
 * - `applyRemote` and `removeRemote` change the directory entry only. Bytes arrive later through `storeBytes`.
 */
export interface AccountFileAdapter {
  kind: AccountFileKind
  list: (accountId: string) => Promise<AccountFileLocalEntry[]>
  /**
   * Adds the entry of a file of the account, or changes its name and metadata. A new entry has no bytes yet.
   * The metadata comes from the network, so the adapter validates it and skips a file whose metadata it cannot read.
   */
  applyRemote: (file: SyncFile, localId: string, accountId: string) => Promise<void>
  /** Another device deleted the file. Removes the entry where it belongs to `accountId`, and keeps bytes that another profile uses. */
  removeRemote: (localId: string, accountId: string) => Promise<void>
  /**
   * The account now holds the file. A device-wide store marks it, so another account never takes it. A store can
   * record deletions here, for example of the versions that the file replaced. The same push sends them.
   */
  markUploaded: (localId: string, accountId: string) => Promise<void>
  /** Stores downloaded bytes of the entry. */
  storeBytes: (localId: string, bytes: Blob, record: AccountFileRecord) => Promise<void>
}

/** The parts of a transfer that reach the network. Tests replace them. */
export interface AccountFileTransport {
  put: (bytes: Blob, target: UploadTarget) => Promise<void>
  download: (source: DownloadSource) => Promise<Blob>
  sha256: (bytes: Blob) => Promise<string>
}

const defaultTransport: AccountFileTransport = {
  put: (bytes, target) => putToTarget(bytes, target),
  download: source => downloadVerified(source),
  sha256: sha256Hex,
}

/** Why the account refuses a write for good, or `undefined` for a failure that can pass. */
function refusalOf(error: unknown): SyncRefusalReason | undefined {
  if (!(error instanceof AccountSyncRequestError))
    return undefined
  switch (error.status) {
    case 400:
    case 422:
      return 'invalid'
    // 402 is a full quota. Both wait until the user frees space or changes the file.
    case 402:
    case 413:
      return 'too-large'
    case 403:
      return 'forbidden'
    default:
      return undefined
  }
}

function hasStatus(error: unknown, ...statuses: number[]) {
  return error instanceof AccountSyncRequestError && statuses.includes(error.status)
}

function recordOf(file: SyncFile, localId: string): AccountFileRecord {
  return { kind: file.kind, localId, revision: file.revision, name: file.name, metadata: file.metadata, sha256: file.sha256 }
}

/** Whether the local entry has a name or metadata that the account does not hold. */
function differsFrom(entry: AccountFileLocalEntry, known: AccountFileRecord) {
  return entry.name !== known.name || !isEqual(entry.metadata ?? null, known.metadata ?? null)
}

function withFile(directory: AccountFileDirectory, file: SyncFile, localId: string): AccountFileDirectory {
  const { [file.id]: _upload, ...uploads } = directory.uploads
  if (file.deletedAt) {
    const { [file.id]: _file, ...files } = directory.files
    return { files, uploads }
  }
  return { files: { ...directory.files, [file.id]: recordOf(file, localId) }, uploads }
}

export interface AccountFileSyncKindOptions {
  client: AccountFileClient
  store: AccountFileStore
  adapters: readonly AccountFileAdapter[]
  /** The sync switch of the files. */
  isEnabled: () => boolean
  /** The local files of a kind changed. The stores read them again. */
  onChanged?: (kind: AccountFileKind) => void
  transport?: AccountFileTransport
}

/**
 * The account file directory as a kind of the account sync: backgrounds, stage backdrops, stickers, and MMD motions.
 *
 * The feed writes the directory entries to the local stores. A push uploads the local files that the account lacks,
 * and sends the renames and the deletions of this device. Bytes download only when a store needs them, see
 * {@link createAccountFileDownloader}.
 *
 * Rules:
 * - A local rename or metadata change that the account does not have wins. The push sends it with the revision that the
 *   device read.
 * - Only a deletion record sends a deletion. A missing local file is not a deletion.
 * - A file keeps its bytes. A changed file under the same id is refused by the account.
 */
export function createAccountFileSyncKind(options: AccountFileSyncKindOptions): SyncKind {
  const { client, store, isEnabled } = options
  const transport = options.transport ?? defaultTransport
  const adapters = new Map(options.adapters.map(adapter => [adapter.kind, adapter]))

  async function applyFile(file: SyncFile, context: SyncRunContext, deleted: ReadonlySet<string>) {
    const adapter = adapters.get(file.kind)
    const localId = decodeAccountFileId(file.id)
    // A kind without a local store on this client stays in the account. A later client reads it from the start.
    // An id that this client did not make names no local file.
    if (!adapter || !localId)
      return
    const directory = await store.getDirectory(context.userId)
    const known = directory.files[file.id]
    if (known && known.revision >= file.revision)
      return
    if (!context.isCurrent())
      return

    const deletedHere = deleted.has(`${file.kind}\n${localId}`)
    let changed = false
    if (file.deletedAt) {
      if (!deletedHere) {
        await adapter.removeRemote(localId, context.userId)
        changed = true
      }
      else {
        await store.removeDeletion({ kind: file.kind, localId })
      }
    }
    else if (!deletedHere) {
      const local = (await adapter.list(context.userId)).find(entry => entry.localId === localId)
      // A local change that the account does not have stays. The push sends it with the new revision.
      const changedHere = local && known && differsFrom(local, known)
      if (!changedHere) {
        await adapter.applyRemote(file, localId, context.userId)
        changed = true
      }
    }
    if (!context.isCurrent())
      return
    await store.updateDirectory(context.userId, current => withFile(current, file, localId))
    // A store that reads again downloads the bytes, and the download reads the directory. So tell it after the write.
    if (changed)
      options.onChanged?.(file.kind)
  }

  async function upload(adapter: AccountFileAdapter, entry: AccountFileLocalEntry, fileId: string, context: SyncRunContext): Promise<SyncFile | undefined> {
    const bytes = await entry.readBytes()
    // An entry without bytes came from the account. Nothing to send.
    if (!bytes)
      return undefined
    const sha256 = await transport.sha256(bytes)
    const directory = await store.getDirectory(context.userId)
    const saved = directory.uploads[fileId]
    const requestId = saved?.sha256 === sha256 ? saved.requestId : nanoid()
    if (requestId !== saved?.requestId)
      await store.updateDirectory(context.userId, current => ({ ...current, uploads: { ...current.uploads, [fileId]: { requestId, sha256 } } }))

    if (!context.isCurrent())
      return undefined
    const forgetRequest = () => store.updateDirectory(context.userId, (current) => {
      const { [fileId]: _upload, ...uploads } = current.uploads
      return { ...current, uploads }
    })
    let target
    try {
      target = await client.reserveUpload({
        id: fileId,
        requestId,
        kind: adapter.kind,
        name: entry.name,
        contentType: entry.contentType ?? bytes.type,
        byteSize: bytes.size,
        sha256,
        metadata: entry.metadata ?? null,
      })
    }
    catch (error) {
      // An expired session or a refused request needs a new request id on the next attempt.
      if (hasStatus(error, 410) || refusalOf(error))
        await forgetRequest()
      throw error
    }

    // The account already holds these bytes. The feed carries the file, or already did.
    if (!target)
      return undefined
    if (!context.isCurrent())
      return undefined
    try {
      await transport.put(bytes, target)
    }
    catch (error) {
      // A previous PUT can have stored the bytes. Completion checks them.
      if (!(error instanceof TransferRequestError) || error.status !== 412)
        throw error
    }
    if (!context.isCurrent())
      return undefined
    return await client.completeUpload(target.uploadId).catch(async (error: unknown) => {
      if (hasStatus(error, 410))
        await forgetRequest()
      throw error
    })
  }

  return {
    key: 'files',
    categories: ['file'],

    async apply(changes: SyncChangeSet, context) {
      const files = changes.files ?? []
      if (files.length === 0 || !context.isCurrent())
        return
      const deleted = new Set((await store.listDeletions()).map(deletion => `${deletion.kind}\n${deletion.localId}`))
      for (const file of files) {
        if (!context.isCurrent())
          return
        await applyFile(file, context, deleted)
      }
    },

    async push(context): Promise<SyncPushResult> {
      const refused: SyncRefusedItem[] = []
      let pending = 0
      if (!isEnabled())
        return { pending, refused }

      const deletions = await store.listDeletions()
      const deleted = new Set(deletions.map(deletion => `${deletion.kind}\n${deletion.localId}`))

      for (const adapter of adapters.values()) {
        for (const entry of await adapter.list(context.userId)) {
          if (!context.isCurrent())
            return { pending, refused }
          if (deleted.has(`${adapter.kind}\n${entry.localId}`))
            continue
          const fileId = encodeAccountFileId(entry.localId)
          if (!fileId) {
            refused.push({ id: entry.localId, reason: 'invalid' })
            continue
          }

          const known = (await store.getDirectory(context.userId)).files[fileId]
          try {
            if (!known) {
              const file = await upload(adapter, entry, fileId, context)
              if (!file || !context.isCurrent())
                continue
              await store.updateDirectory(context.userId, current => withFile(current, file, entry.localId))
              await adapter.markUploaded(entry.localId, context.userId)
            }
            else if (differsFrom(entry, known)) {
              const file = await client.update(fileId, { name: entry.name, metadata: entry.metadata ?? null }, known.revision)
              if (!context.isCurrent())
                return { pending, refused }
              await store.updateDirectory(context.userId, current => withFile(current, file, entry.localId))
            }
          }
          catch (error) {
            const reason = refusalOf(error)
            if (reason) {
              refused.push({ id: entry.localId, reason })
              continue
            }
            // Another device changed the file, or the id names other bytes. An update waits for the next feed read.
            if (hasStatus(error, 409)) {
              if (known)
                pending += 1
              else
                refused.push({ id: entry.localId, reason: 'conflict' })
              continue
            }
            throw error
          }
        }
      }

      // Read the records again: an upload of this run can retire the files that it replaced, see `markUploaded`.
      for (const deletion of await store.listDeletions()) {
        if (!context.isCurrent())
          return { pending, refused }
        const fileId = encodeAccountFileId(deletion.localId)
        const known = fileId ? (await store.getDirectory(context.userId)).files[fileId] : undefined
        // The feed was read to its end, so the account does not hold a file that the directory lacks.
        if (!fileId || !known) {
          await store.removeDeletion(deletion)
          continue
        }
        try {
          await client.remove(fileId, known.revision)
        }
        catch (error) {
          // Another device changed the file. The next run reads the change first.
          if (hasStatus(error, 409)) {
            pending += 1
            continue
          }
          if (!hasStatus(error, 404))
            throw error
        }
        if (!context.isCurrent())
          return { pending, refused }
        await store.updateDirectory(context.userId, (current) => {
          const { [fileId]: _file, ...files } = current.files
          return { ...current, files }
        })
        await store.removeDeletion(deletion)
      }

      return { pending, refused }
    },

    async reset(context) {
      await store.clearDirectory(context.userId)
    },
  }
}

export interface AccountFileDownloaderOptions {
  client: AccountFileClient
  store: AccountFileStore
  adapters: readonly AccountFileAdapter[]
  /** The bytes of a file of a kind arrived. The stores of other windows read them again. */
  onChanged?: (kind: AccountFileKind) => void
  transport?: AccountFileTransport
}

/**
 * Downloads the bytes of a file of the account when a store needs them, for example when the stage shows a backdrop
 * that came from another device. Two calls for one file share one download.
 *
 * @returns The bytes, or `undefined` when the directory of the account does not list the file.
 */
export function createAccountFileDownloader(options: AccountFileDownloaderOptions) {
  const transport = options.transport ?? defaultTransport
  const adapters = new Map(options.adapters.map(adapter => [adapter.kind, adapter]))
  const running = new Map<string, Promise<Blob | undefined>>()

  async function download(accountId: string, kind: AccountFileKind, localId: string, isCurrent: () => boolean) {
    const adapter = adapters.get(kind)
    const fileId = encodeAccountFileId(localId)
    if (!adapter || !fileId)
      return undefined
    const record = (await options.store.getDirectory(accountId)).files[fileId]
    if (!record || record.kind !== kind || !isCurrent())
      return undefined
    const source = await options.client.createDownload(fileId)
    if (!isCurrent())
      return undefined
    const bytes = await transport.download(source)
    if (!isCurrent())
      return undefined
    await adapter.storeBytes(localId, bytes, record)
    options.onChanged?.(kind)
    return bytes
  }

  return {
    /** Reads the bytes of one file. `isCurrent` returns `false` after a sign-out or an account change. */
    fetchBytes(accountId: string, kind: AccountFileKind, localId: string, isCurrent: () => boolean) {
      const key = `${accountId}\n${kind}\n${localId}`
      let task = running.get(key)
      if (!task) {
        task = download(accountId, kind, localId, isCurrent).finally(() => running.delete(key))
        running.set(key, task)
      }
      return task
    },
  }
}

export type AccountFileDownloader = ReturnType<typeof createAccountFileDownloader>
