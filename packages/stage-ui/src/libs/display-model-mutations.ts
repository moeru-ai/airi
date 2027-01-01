import type { CloudDisplayModel } from '../services/display-model-sync'

import { deleteCloudDisplayModel, renameCloudDisplayModel } from '../services/display-model-sync'

/** A request without a response must not block later sync runs. */
export const METADATA_REQUEST_TIMEOUT_MS = 10_000

interface ModelMirror {
  put: (items: readonly CloudDisplayModel[]) => Promise<void>
}

/** Record a rename before the next sync reads the directory, even if the change feed has not caught up. */
export async function renameAccountModel(model: CloudDisplayModel, name: string, mirror?: ModelMirror) {
  const renamed = await renameCloudDisplayModel(model.id, name, model.revision, AbortSignal.timeout(METADATA_REQUEST_TIMEOUT_MS))
  await mirror?.put([renamed])
  return renamed
}

/** The server returns no body on deletion. Mirror the next revision until the feed supplies the timestamp. */
export async function deleteAccountModel(model: CloudDisplayModel, mirror?: ModelMirror) {
  await deleteCloudDisplayModel(model.id, model.revision)
  const deleted = { ...model, revision: model.revision + 1, deletedAt: new Date().toISOString() }
  await mirror?.put([deleted])
  return deleted
}
