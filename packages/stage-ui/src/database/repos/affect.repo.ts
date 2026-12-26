import type { CharacterAffect } from '../../types/affect'

import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

const records = prefixStorage(storage, 'affect')

/** One read-modify-write at a time for all windows, so two observations cannot overwrite each other. */
function write<T>(run: () => Promise<T>) {
  return navigator.locks.request('airi:affect', run)
}

/** Character-scoped emotional state on this device, one record for each character card id. */
export const affectRepo = {
  async get(persona: string) {
    return await records.getItem<CharacterAffect>(persona) ?? undefined
  },
  async list() {
    return (await listRawItems<CharacterAffect>(records, '')).map(([, record]) => record)
  },
  /** Reads the current record under the write lock, saves the result of `update`, and returns it. */
  async update(persona: string, update: (current: CharacterAffect | undefined) => CharacterAffect | Promise<CharacterAffect>) {
    return write(async () => {
      const current = await records.getItem<CharacterAffect>(persona) ?? undefined
      const next = await update(current)
      await records.setItemRaw<CharacterAffect>(persona, next)
      return next
    })
  },
  async remove(persona: string) {
    await write(() => records.removeItem(persona))
  },
  async clear() {
    await write(() => records.clear())
  },
}
