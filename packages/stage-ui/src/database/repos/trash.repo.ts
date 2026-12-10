import type { TrashItem, TrashKind } from '../../types/trash'

import { defineEventa } from '@moeru/eventa'
import { createContext as createBroadcastChannelContext } from '@moeru/eventa/adapters/broadcast-channel'
import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

const records = prefixStorage(storage, 'trash')

/** The recycle bin changed in another window. Each window then reads it again. */
export const trashChangedEvent = defineEventa('eventa:trash:changed')

const listeners = new Set<() => void>()
let context: ReturnType<typeof createBroadcastChannelContext>['context'] | undefined

/** Other windows of the app share the recycle bin. The channel exists only where the runtime has `BroadcastChannel`. */
function getContext() {
  if (!context && typeof BroadcastChannel !== 'undefined') {
    context = createBroadcastChannelContext(new BroadcastChannel('proj-airi:trash')).context
    context.on(trashChangedEvent, () => listeners.forEach(listener => listener()))
  }
  return context
}

/** Tells the listeners of this window and the other windows that the recycle bin changed. */
function changed() {
  listeners.forEach(listener => listener())
  getContext()?.emit(trashChangedEvent, undefined)
}

const localLocks = new Map<string, Promise<unknown>>()

/**
 * Runs `run` while no other restore or purge of the same item runs, in any window. Without Web Locks, for example in
 * Node tests, the lock covers this module only.
 */
export function withTrashItemLock<T>(kind: TrashKind, itemId: string, run: () => Promise<T>): Promise<T> {
  const name = `airi:trash:${keyOf(kind, itemId)}`
  if (globalThis.navigator?.locks)
    return globalThis.navigator.locks.request(name, run)
  const previous = localLocks.get(name) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(run)
  localLocks.set(name, next)
  return next.finally(() => {
    if (localLocks.get(name) === next)
      localLocks.delete(name)
  })
}

/** Calls `listener` after each change of the recycle bin, in this window or another one. Returns the unsubscribe. */
export function onTrashChanged(listener: () => void) {
  getContext()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function keyOf(kind: TrashKind, itemId: string) {
  return `${kind}/${itemId}`
}

/** The recycle bin of this device. It keeps deleted items, one record each, keyed by kind and item id. */
export const trashRepo = {
  /** Every item, newest deletion first. */
  async list() {
    const items = (await listRawItems<TrashItem>(records, '')).map(([, item]) => item)
    return items.sort((left, right) => right.deletedAt - left.deletedAt)
  },
  async get<K extends TrashKind>(kind: K, itemId: string) {
    return await records.getItemRaw<TrashItem<K>>(keyOf(kind, itemId)) ?? undefined
  },
  /** Stores the item. A later deletion of the same item replaces the earlier record. */
  async put(item: TrashItem) {
    await records.setItemRaw<TrashItem>(keyOf(item.kind, item.itemId), item)
    changed()
  },
  async remove(kind: TrashKind, itemId: string) {
    await records.removeItem(keyOf(kind, itemId))
    changed()
  },
  /** Deletes every item. Only deleting all data uses it. */
  async clear() {
    const keys = await records.getKeys()
    await Promise.all(keys.map(key => records.removeItem(key)))
    changed()
  },
}
