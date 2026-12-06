import type { TrashItem, TrashKind } from '../../types/trash'

import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

const records = prefixStorage(storage, 'trash')

const listeners = new Set<() => void>()
// Other windows of the app share the recycle bin. A channel tells them about each change.
const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('airi:trash')
channel?.addEventListener('message', () => listeners.forEach(listener => listener()))

/** Tells the listeners of this window and the other windows that the recycle bin changed. */
function changed() {
  listeners.forEach(listener => listener())
  channel?.postMessage('changed')
}

/** Calls `listener` after each change of the recycle bin, in this window or another one. Returns the unsubscribe. */
export function onTrashChanged(listener: () => void) {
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
