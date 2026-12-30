import type { Pinia } from 'pinia'
import type { EffectScope } from 'vue'

import type { TransferTask } from '../libs/file-transfer/transfer-queue'
import type { CloudDisplayModel } from '../services/display-model-sync'
import type { DisplayModelFile } from './display-models'

import { errorMessageFrom } from '@moeru/std'
import { createEventHook, useIntervalFn } from '@vueuse/core'
import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia } from 'pinia'
import { computed, effectScope, onScopeDispose, ref, watch } from 'vue'

import * as v from 'valibot'

import { itemMirrorRepo } from '../database/repos/account-sync.repo'
import { displayModelsRepo } from '../database/repos/display-models.repo'
import { createItemMirror, DISPLAY_MODELS_FEED } from '../libs/account-sync/item-mirror'
import { createImageThumbnail } from '../libs/chat-sync/image-thumbnail'
import { encodeDisplayModelPreview } from '../libs/display-model-preview'
import { isPermanentTransferFailure, TransferRequestError } from '../libs/file-transfer/request-error'
import { putToTarget, sha256Hex } from '../libs/file-transfer/transfer'
import { TransferQueue } from '../libs/file-transfer/transfer-queue'
import { SyncRunner, watchSyncTriggers } from '../libs/sync-runner'
import {
  completeDisplayModelPreview,
  completeDisplayModelUpload,
  deleteCloudDisplayModel,
  listCloudDisplayModels,
  renameCloudDisplayModel,
  reserveDisplayModelPreview,
  reserveDisplayModelUpload,
} from '../services/display-model-sync'
import { useAuthStore } from './auth'
import { useProfilesStore } from './profiles'
import { useSyncPreferencesStore } from './sync-preferences'

const uploadTaskKind = 'upload-display-model'
const UploadPayloadSchema = v.object({
  modelId: v.string(),
  request: v.optional(v.object({ id: v.string(), format: v.string(), sha256: v.string(), name: v.string() })),
})

/** A request without a response must not block all later runs. */
const METADATA_REQUEST_TIMEOUT_MS = 10_000
/** A preview is at most a few hundred kilobytes. One minute covers a slow mobile connection. */
const PREVIEW_TRANSFER_TIMEOUT_MS = 60_000

/** Encodes a generated preview for the account, with its checksum and its ThumbHash. */
async function preparePreview(previewImage: string) {
  const bytes = await encodeDisplayModelPreview(previewImage)
  return { bytes, sha256: await sha256Hex(bytes), thumbnail: await createImageThumbnail(bytes) }
}
/**
 * Another device can add a model while this window has focus and stays visible. With the account sync, the change feed
 * delivers each change, and this poll does not run.
 */
const POLL_INTERVAL_MS = 10 * 60 * 1000

/**
 * The account that sync runs for in this window. Undefined when no account is signed in, the feature is off,
 * or the token can belong to another account during a sign-in. `authedFetch` sends the current token,
 * so a request made in that state can write the files of one account into another.
 */
export function resolveCloudOwnerId(pinia?: Pinia) {
  const auth = useAuthStore(pinia)
  const profiles = useProfilesStore(pinia)
  return auth.isAuthenticated
    && auth.isSessionVerified
    && profiles.canSyncAccount(auth.userId)
    && useSyncPreferencesStore(pinia).isEnabled('characters')
    ? auth.userId
    : undefined
}

/**
 * The account directory of display models, and the upload queue that fills it.
 *
 * The leader window owns the queue and runs the reconciliation. Every window reads the state.
 * Local files stay out of the state: `localRevision` tells each window to read them again.
 * Downloads run in the window that needs the file, because a leader-routed call rejects after 30 seconds.
 *
 * Each run compares the directory with the local copies, so a failed run loses nothing:
 * - A deletion marker removes the local copy.
 * - A name follows the side that changed it. `syncedName` is the common base.
 *   If both sides changed it, the account value wins, as in `libs/document-sync`.
 * - A failed upload runs again, except after a refusal that a retry cannot change.
 */
export const useDisplayModelCloudStore = defineStore('display-model-cloud', () => {
  const pinia = getActivePinia()
  // Written only in the leader.
  const ownerId = ref<string>()
  const models = ref<CloudDisplayModel[]>([])
  const directoryLoaded = ref(false)
  const uploads = ref<Record<string, TransferTask['status']>>({})
  /**
   * Whole percent of the bytes that the running upload sent, by model ID. The selector shows it as a bar.
   * A model has no entry before its PUT starts, for example while the window computes the checksum.
   * Only a change of the whole percent writes the state, so other windows get at most 101 updates for each upload.
   */
  const uploadProgress = ref<Record<string, number>>({})
  const errors = ref<Record<string, string>>({})
  /** Models whose preview the account refused, by id. They are not sent again in this window. */
  const refusedPreviews = new Set<string>()
  /** The request id of a preview upload, by model id. A retry sends the same one, so it reserves nothing twice. */
  const previewRequestIds = new Map<string, string>()
  /** Increases after a local file changes. Each window reads the files again. */
  const localRevision = ref(0)
  /** Increases after each run that reached the server. A window retries a model that it could not load. */
  const completedRuns = ref(0)
  /**
   * The models whose upload or rename waits: queued, running, or failed uploads, and failed renames. With the account
   * sync, each run of the engine starts a run of this store while any wait, so a failure goes again without a poll.
   */
  /** Models whose preview failed for a reason that can pass, by id. The account sync runs again while any is left. */
  const retryPreviews = ref<string[]>([])
  const accountSyncPending = computed(() => new Set([...Object.keys(uploads.value), ...Object.keys(errors.value), ...retryPreviews.value]).size)

  /** The account sync runs in this window. See {@link attachAccountSync}. */
  let accountSyncAttached = false

  // Reports IDs that the account deleted. It fires only in the leader.
  const modelsDeleted = createEventHook<[deletedIds: string[]]>()

  const transferQueue = new TransferQueue(
    { [uploadTaskKind]: runUploadTask },
    {
      save: task => displayModelsRepo.saveUpload(task),
      remove: id => displayModelsRepo.removeUpload(id),
      list: () => displayModelsRepo.listUploads(),
    },
    (task, removed) => {
      const { [task.id]: _previous, ...rest } = uploads.value
      uploads.value = removed ? rest : { ...rest, [task.id]: task.status }
      if (removed || task.status !== 'running')
        clearUploadProgress(task.id)
      if (task.status === 'failed' && !removed)
        setError(task.id, task.error ?? 'Upload failed')
    },
    error => !isPermanentTransferFailure(error),
  )

  const runner = new SyncRunner(reconcile, {
    onError: error => console.error('[display-models] Synchronization failed:', errorMessageFrom(error)),
  })

  // The account of the queue in this window. It is not state: `ownerId` replicates to a new leader,
  // whose queue still has to start and load the persisted tasks.
  let queueOwnerId: string | undefined
  let stopOwnerGuard: (() => void) | undefined
  let triggers: EffectScope | undefined
  let disposed = false
  onScopeDispose(() => {
    disposed = true
    stopOwnerGuard?.()
    triggers?.stop()
    runner.dispose()
    transferQueue.deactivate()
  })

  function setError(id: string, message: string) {
    errors.value = { ...errors.value, [id]: message }
  }

  function setUploadProgress(id: string, sentBytes: number, totalBytes: number) {
    // The server refuses an empty file, so a size of 0 only reaches the store before that refusal.
    const percent = totalBytes > 0 ? Math.min(100, Math.floor(sentBytes * 100 / totalBytes)) : 0
    if (uploadProgress.value[id] !== percent)
      uploadProgress.value = { ...uploadProgress.value, [id]: percent }
  }

  function clearUploadProgress(id: string) {
    if (!(id in uploadProgress.value))
      return
    const { [id]: _cleared, ...rest } = uploadProgress.value
    uploadProgress.value = rest
  }

  function clearError(id: string) {
    if (!(id in errors.value))
      return
    const { [id]: _cleared, ...rest } = errors.value
    errors.value = rest
  }

  /**
   * Stops the queue in the same task as an account change. A queued run comes too late, because
   * an active upload sends its next request with the token of the new account.
   * Only the window that owns the queue installs this, so the state writes stay in the leader.
   */
  function guardQueueOwner(owner: string) {
    stopOwnerGuard?.()
    stopOwnerGuard = watch(() => resolveCloudOwnerId(pinia), (current) => {
      if (current === owner)
        return
      stopOwnerGuard?.()
      stopOwnerGuard = undefined
      queueOwnerId = undefined
      transferQueue.deactivate()
    }, { flush: 'sync' })
  }

  async function switchOwner(next: string | undefined) {
    stopOwnerGuard?.()
    stopOwnerGuard = undefined
    transferQueue.deactivate()
    queueOwnerId = next
    // A new leader of the same account keeps the replicated directory.
    if (ownerId.value !== next) {
      ownerId.value = next
      models.value = []
      directoryLoaded.value = false
      errors.value = {}
      retryPreviews.value = []
      refusedPreviews.clear()
      previewRequestIds.clear()
    }
    if (next) {
      guardQueueOwner(next)
      await transferQueue.activate(next)
    }
  }

  /**
   * The mirror of the account directory that the change feed fills, while the account sync runs. Without it, each run
   * reads the full list.
   */
  function mirrorOf(owner: string) {
    if (!accountSyncAttached)
      return undefined
    return createItemMirror({ feed: DISPLAY_MODELS_FEED, store: itemMirrorRepo, accountId: owner, isCurrent: () => resolveCloudOwnerId(pinia) === owner })
  }

  /** Reads the directory from the mirror, or the full list before the mirror is complete. */
  async function readDirectory(owner: string) {
    const mirror = mirrorOf(owner)
    const mirrored = await mirror?.read()
    if (mirrored)
      return mirrored
    const listed = await listCloudDisplayModels(AbortSignal.timeout(METADATA_REQUEST_TIMEOUT_MS))
    await mirror?.put(listed)
    return listed
  }

  async function reconcile() {
    const owner = resolveCloudOwnerId(pinia)
    // Compare both. The guard clears only the queue owner, and the replicated directory of the previous account must go too.
    if (owner !== queueOwnerId || owner !== ownerId.value)
      await switchOwner(owner)
    if (!owner)
      return
    if (!await useProfilesStore(pinia).ensureAccountProfile(owner))
      return
    if (disposed || resolveCloudOwnerId(pinia) !== owner)
      return

    const listed = await readDirectory(owner)
    // The account changed during the request. The trigger of that change queues a run for the new account.
    if (disposed || resolveCloudOwnerId(pinia) !== owner)
      return

    const live = listed.filter(model => !model.deletedAt)
    if (!isEqual(live, models.value))
      models.value = live
    directoryLoaded.value = true

    const deletedIds = listed.filter(model => model.deletedAt).map(model => model.id)
    await reconcileLocalCopies(owner, new Set(deletedIds))
    await transferQueue.retryFailed()
    completedRuns.value++

    // The server keeps deletion markers, so each run reports them again. Removing a
    // reference that is already gone changes nothing.
    if (deletedIds.length > 0)
      await modelsDeleted.trigger(deletedIds)
  }

  async function reconcileLocalCopies(owner: string, deletedIds: Set<string>) {
    let changed = false
    const records = await displayModelsRepo.list()
    // A model removed from this device has no preview left to send. Its retry must not keep the sync pending.
    const keptIds = new Set(records.filter(record => record.cloudOwnerId === owner && !deletedIds.has(record.id)).map(record => record.id))
    retryPreviews.value = retryPreviews.value.filter(id => keptIds.has(id))
    for (const record of records) {
      // The account changed during this run. A rename would go out with the token of the new account.
      if (resolveCloudOwnerId(pinia) !== owner)
        return
      if (record.cloudOwnerId !== owner)
        continue

      if (deletedIds.has(record.id)) {
        await transferQueue.cancel(record.id)
        await displayModelsRepo.remove(record.id)
        changed = true
        continue
      }

      const cloud = models.value.find(model => model.id === record.id)
      if (cloud && await reconcileName(record, cloud))
        changed = true
      await reconcilePreview(record)
    }
    if (changed)
      localRevision.value++
  }

  /** Returns true when the local record changed. */
  async function reconcileName(record: DisplayModelFile, cloud: CloudDisplayModel) {
    if (record.name === cloud.name) {
      clearError(record.id)
      if (record.syncedName === cloud.name)
        return false
      await displayModelsRepo.save({ ...record, syncedName: cloud.name })
      return false
    }

    const localChanged = record.syncedName !== undefined && record.name !== record.syncedName
    const cloudChanged = record.syncedName === undefined || cloud.name !== record.syncedName
    if (!localChanged || cloudChanged) {
      clearError(record.id)
      await displayModelsRepo.save({ ...record, name: cloud.name, syncedName: cloud.name })
      return true
    }

    try {
      const renamed = await renameCloudDisplayModel(record.id, record.name, cloud.revision, AbortSignal.timeout(METADATA_REQUEST_TIMEOUT_MS))
      // The next run reads the mirror, so it must hold the new name before the feed delivers it.
      if (ownerId.value)
        await mirrorOf(ownerId.value)?.put([renamed])
      models.value = models.value.map(model => model.id === renamed.id ? renamed : model)
      clearError(record.id)
      // The user can rename again during the request. Only the server can change the sent name, for example by trimming it.
      const latest = await displayModelsRepo.get(record.id)
      if (!latest)
        return false
      await displayModelsRepo.save({ ...latest, name: latest.name === record.name ? renamed.name : latest.name, syncedName: renamed.name })
      return true
    }
    catch (error) {
      // The local name stays. The next run compares the names again.
      setError(record.id, errorMessageFrom(error) ?? 'Rename failed')
      return false
    }
  }

  function setPreviewRetry(id: string, retry: boolean) {
    if (retry === retryPreviews.value.includes(id))
      return
    retryPreviews.value = retry ? [...retryPreviews.value, id] : retryPreviews.value.filter(item => item !== id)
  }

  /**
   * Uploads the preview of a local copy when the account has none, for example a model uploaded before previews synced.
   * The image goes to object storage, and the account keeps its checksum and a ThumbHash.
   * A failure only logs: the preview is a thumbnail, and the model itself is synced.
   */
  async function reconcilePreview(record: DisplayModelFile) {
    const cloud = models.value.find(model => model.id === record.id)
    if (!cloud || cloud.preview || !record.previewImage?.startsWith('data:') || refusedPreviews.has(record.id)) {
      setPreviewRetry(record.id, false)
      return
    }
    const prepared = await preparePreview(record.previewImage).catch((error: unknown) => {
      // The same preview fails the same way, so it is not tried again in this window.
      refusedPreviews.add(record.id)
      console.warn('[display-model-cloud] the preview could not be encoded:', errorMessageFrom(error))
      return undefined
    })
    // The account changed during the encoding. The request would go out with the token of the new account.
    if (!prepared || resolveCloudOwnerId(pinia) !== record.cloudOwnerId)
      return
    try {
      const requestId = previewRequestIds.get(record.id) ?? nanoid()
      previewRequestIds.set(record.id, requestId)
      const target = await reserveDisplayModelPreview(record.id, { requestId, contentType: prepared.bytes.type, byteSize: prepared.bytes.size, sha256: prepared.sha256 }, AbortSignal.timeout(METADATA_REQUEST_TIMEOUT_MS))
      // The account already has these bytes. The next directory read carries them.
      if (!target) {
        setPreviewRetry(record.id, false)
        return
      }
      try {
        // The bytes get their own deadline, so a slow connection still finishes a small image.
        await putToTarget(prepared.bytes, target, { signal: AbortSignal.timeout(PREVIEW_TRANSFER_TIMEOUT_MS) })
      }
      catch (error) {
        // A previous PUT can have stored the bytes. Completion checks them.
        if (!(error instanceof TransferRequestError) || error.status !== 412)
          throw error
      }
      const updated = await completeDisplayModelPreview(record.id, target.uploadId, prepared.thumbnail, AbortSignal.timeout(METADATA_REQUEST_TIMEOUT_MS))
      previewRequestIds.delete(record.id)
      // The next run reads the mirror, so it must hold the preview before the feed delivers it.
      if (ownerId.value)
        await mirrorOf(ownerId.value)?.put([updated])
      models.value = models.value.map(model => model.id === updated.id ? updated : model)
      setPreviewRetry(record.id, false)
    }
    catch (error) {
      // A refusal stays for this window. A conflict, an expired upload, or a network failure tries again on the next run.
      const status = error instanceof TransferRequestError ? error.status : undefined
      if (status === 409 || status === 410)
        previewRequestIds.delete(record.id)
      const refused = isPermanentTransferFailure(error) && status !== 409 && status !== 410
      if (refused)
        refusedPreviews.add(record.id)
      setPreviewRetry(record.id, !refused)
      console.warn('[display-model-cloud] the preview did not reach the account:', errorMessageFrom(error))
    }
  }

  async function runUploadTask(task: TransferTask, signal: AbortSignal) {
    const { modelId, request } = v.parse(UploadPayloadSchema, task.payload)
    const record = await displayModelsRepo.get(modelId)
    // The model was removed from this device before its turn. Nothing is left to upload.
    if (!record)
      return

    async function saveUploadPayload(payload: v.InferOutput<typeof UploadPayloadSchema>) {
      signal.throwIfAborted()
      await displayModelsRepo.saveUpload({ ...task, payload })
      task.payload = payload
      signal.throwIfAborted()
    }

    const format = record.format as CloudDisplayModel['format']
    const sha256 = await sha256Hex(record.file)
    const reservation = request?.sha256 === sha256 && request.format === format ? request : { id: nanoid(), format, sha256, name: record.name }
    if (reservation !== request)
      await saveUploadPayload({ modelId, request: reservation })

    signal.throwIfAborted()
    const upload = await reserveDisplayModelUpload({
      id: modelId,
      requestId: reservation.id,
      format,
      name: reservation.name,
      originalFilename: record.file.name,
      byteSize: record.file.size,
      sha256,
    }, signal).catch(async (error: unknown) => {
      if (isPermanentTransferFailure(error) || (error instanceof TransferRequestError && error.status === 410))
        await saveUploadPayload({ modelId })
      throw error
    })

    // A completed replay returns no model. Use the same name that the server saved.
    let syncedName = reservation.name.trim()
    if (upload) {
      setUploadProgress(modelId, 0, record.file.size)
      try {
        await putToTarget(record.file, upload, {
          signal,
          onProgress: (sentBytes) => {
            if (!signal.aborted)
              setUploadProgress(modelId, sentBytes, record.file.size)
          },
        })
      }
      catch (error) {
        // A previous PUT can have stored the bytes. Completion verifies them.
        if (!(error instanceof TransferRequestError) || error.status !== 412)
          throw error
      }
      const model = await completeDisplayModelUpload(upload.uploadId, signal).catch(async (error: unknown) => {
        if (error instanceof TransferRequestError && (error.status === 410 || error.status === 422))
          await saveUploadPayload({ modelId })
        throw error
      })
      syncedName = model.name
      await mirrorOf(task.ownerId)?.put([model])
    }

    if (signal.aborted)
      return
    // Read again, because the user can rename the model during the upload. The next run sends that name.
    const latest = await displayModelsRepo.get(modelId)
    if (!latest)
      return
    await displayModelsRepo.save({ ...latest, cloudOwnerId: task.ownerId, syncedName })
    localRevision.value++
    clearError(modelId)
    await runner.request()
  }

  /** Compares the directory with the local copies. Resolves after the run, and logs a failure. */
  async function synchronize() {
    await runner.request()
  }

  /**
   * Queues a local model for upload. Calling it again after a failure retries the upload.
   * The caller names the account that requested the upload. The session can change while
   * this action waits for a run, and the queue must not take the file for another account.
   */
  async function queueUpload(id: string, requestedOwnerId: string) {
    if (queueOwnerId !== requestedOwnerId)
      await runner.request()
    if (queueOwnerId !== requestedOwnerId)
      return

    if (uploads.value[id] === 'failed') {
      clearError(id)
      await transferQueue.retry(id)
      return
    }
    if (uploads.value[id])
      return
    await transferQueue.enqueue({ id, kind: uploadTaskKind, payload: { modelId: id } })
  }

  async function cancelUpload(id: string) {
    await transferQueue.cancel(id)
  }

  /** Rename without downloading the file. Reject stale revisions and replies for a previous account. */
  async function renameRemoteModel(owner: string, id: string, name: string, revision: number) {
    // The replicated directory can still belong to the old session during an account switch.
    const isCurrent = () => !disposed && owner === ownerId.value && owner === resolveCloudOwnerId(pinia)
    if (!isCurrent() || !models.value.some(model => model.id === id && model.revision === revision))
      return
    try {
      const renamed = await renameCloudDisplayModel(id, name, revision, AbortSignal.timeout(METADATA_REQUEST_TIMEOUT_MS))
      if (!isCurrent() || !models.value.some(model => model.id === id && model.revision <= renamed.revision))
        return
      await mirrorOf(owner)?.put([renamed])
      if (!isCurrent())
        return
      models.value = models.value.map(model => model.id === id && model.revision <= renamed.revision ? renamed : model)
      clearError(id)
    }
    catch (error) {
      if (isCurrent())
        setError(id, errorMessageFrom(error) ?? 'Rename failed')
    }
  }

  /** Deletes the model from the account. Other devices drop their copy on their next run. */
  async function deleteModel(id: string) {
    // Another device can have renamed the model. A stale revision is refused.
    await runner.request()
    const cloud = models.value.find(model => model.id === id)
    // The account of the request. An account change during the request must not write this deletion into the mirror
    // of the next account, and the mirror writes only while this account is current.
    const owner = ownerId.value
    if (!cloud || !owner)
      return

    const mirror = mirrorOf(owner)
    await deleteCloudDisplayModel(id, cloud.revision)
    // The server answers a deletion without the model. Its deletion takes the next revision.
    await mirror?.put([{ ...cloud, revision: cloud.revision + 1, deletedAt: new Date().toISOString() }])
    await transferQueue.cancel(id)
    await displayModelsRepo.remove(id)
    localRevision.value++
    await modelsDeleted.trigger([id])
    await runner.request()
  }

  /**
   * The account sync of this window calls it when the feature turns on or off. While on, the change feed fills the
   * mirror and starts each run, and the poll does nothing. Each window calls it for itself, so it is no synced action.
   */
  function attachAccountSync(attached: boolean) {
    accountSyncAttached = attached
  }

  async function announceLocalChange() {
    localRevision.value++
  }

  /**
   * Starts the triggers of this window. A second call changes nothing.
   * Every window that shows models calls it, and the action routes each request to the leader.
   */
  function start() {
    if (triggers || disposed)
      return

    triggers = effectScope(true)
    triggers.run(() => {
      watchSyncTriggers(async () => {
        try {
          await useDisplayModelCloudStore(pinia).synchronize()
        }
        catch (error) {
          console.error('[display-models] Failed to request synchronization:', errorMessageFrom(error))
        }
      }, {
        sources: [() => resolveCloudOwnerId(pinia)],
      })
      useIntervalFn(() => {
        if (!accountSyncAttached)
          void useDisplayModelCloudStore(pinia).synchronize().catch(error => console.error('[display-models] Failed to request synchronization:', errorMessageFrom(error)))
      }, POLL_INTERVAL_MS)
    })
  }

  return {
    ownerId,
    models,
    directoryLoaded,
    uploads,
    uploadProgress,
    errors,
    localRevision,
    completedRuns,
    accountSyncPending,

    start,
    synchronize,
    queueUpload,
    cancelUpload,
    renameRemoteModel,
    deleteModel,
    announceLocalChange,
    attachAccountSync,
    onModelsDeleted: modelsDeleted.on,
  }
}, {
  synced: {
    actions: ['synchronize', 'queueUpload', 'cancelUpload', 'renameRemoteModel', 'deleteModel', 'announceLocalChange'],
    state: true,
  },
})
