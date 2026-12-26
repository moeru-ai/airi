import type { MMDMotionDescriptor } from '@proj-airi/stage-ui-mmd/stores/mmd'

import type { AccountFileAdapter, AccountFileLocalEntry } from '../../libs/account-sync/file-kind'

import { getProfileSettingValue, modelScopedSettingKey } from '@proj-airi/stage-shared/storage'
import { mmdMotionFiles } from '@proj-airi/stage-ui-mmd/stores/mmd'

import { displayModelsRepo } from '../../database/repos/display-models.repo'

/** VMD has no registered media type. The account takes this one. */
const VMD_CONTENT_TYPE = 'application/x-vmd'

/** The motions that the models of this profile list. The list of each model is a setting, so it syncs with the settings. */
async function listedMotions() {
  const motions = new Map<string, MMDMotionDescriptor>()
  for (const model of await displayModelsRepo.list()) {
    for (const motion of getProfileSettingValue<MMDMotionDescriptor[]>(modelScopedSettingKey(model.id, 'mmd.motions')) ?? [])
      motions.set(motion.id, motion)
  }
  return motions
}

/**
 * The imported MMD motions as the `mmd-motion` kind of the account files.
 *
 * The list of motions of each model is a setting of the profile, so it reaches another device with the settings. The
 * account files carry only the bytes. A remote change of the directory has nothing to write here, and the stage
 * downloads a missing file when it loads the motion.
 *
 * A remote deletion keeps the bytes: the device pool is shared by every profile, and the list of this profile already
 * dropped the motion with the settings.
 */
export const mmdMotionFileAdapter: AccountFileAdapter = {
  kind: 'mmd-motion',

  async list() {
    const entries: AccountFileLocalEntry[] = []
    for (const motion of (await listedMotions()).values()) {
      entries.push({
        localId: motion.id,
        name: motion.name,
        contentType: VMD_CONTENT_TYPE,
        readBytes: async () => (await mmdMotionFiles.get(motion.id))?.file,
      })
    }
    return entries
  },

  async applyRemote() {},
  async removeRemote() {},
  async markUploaded() {},

  async storeBytes(localId, bytes, record) {
    await mmdMotionFiles.put({ id: localId, name: record.name, file: new File([bytes], `${record.name}.vmd`, { type: VMD_CONTENT_TYPE }) })
  },
}
