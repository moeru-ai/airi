import type { CharacterAffect } from '../../types/affect'

import { defineEventa } from '@moeru/eventa'
import { createContext as createBroadcastChannelContext } from '@moeru/eventa/adapters/broadcast-channel'
import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

const records = prefixStorage(storage, 'affect')

/** The affect records changed in another window. Each window then reads them again. */
export const affectChangedEvent = defineEventa('eventa:affect:changed')

const listeners = new Set<() => void>()
let context: ReturnType<typeof createBroadcastChannelContext>['context'] | undefined

/** Other windows of the app share affect state. The channel exists only where the runtime has `BroadcastChannel`. */
function getContext() {
  if (!context && typeof BroadcastChannel !== 'undefined') {
    context = createBroadcastChannelContext(new BroadcastChannel('proj-airi:affect')).context
    context.on(affectChangedEvent, () => listeners.forEach(listener => listener()))
  }
  return context
}

/** Tells the listeners of this window and the other windows that affect records changed. */
function changed() {
  listeners.forEach(listener => listener())
  getContext()?.emit(affectChangedEvent, undefined)
}

/** Calls `listener` after each change of affect records, in this window or another one. Returns the unsubscribe. */
export function onAffectChanged(listener: () => void) {
  getContext()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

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
    const next = await write(async () => {
      const current = await records.getItem<CharacterAffect>(persona) ?? undefined
      const next = await update(current)
      await records.setItemRaw<CharacterAffect>(persona, next)
      return next
    })
    changed()
    return next
  },
  async remove(persona: string) {
    await write(() => records.removeItem(persona))
    changed()
  },
  async clear() {
    await write(() => records.clear())
    changed()
  },
}
