import type { SyncChangeSet, SyncDisplayModel, SyncProvider } from '@proj-airi/server-sdk-shared/v2'

import type { SyncApplyOrigin, SyncKind, SyncRunContext } from './engine'

/** A kind of account items that the feed delivers whole, one item for each id, for example display models. */
export interface ItemFeed<Key extends 'displayModels' | 'providers', Item extends { id: string }> {
  /** The name of the mirror. */
  name: string
  category: 'display-model' | 'provider'
  changeSetKey: Key
  /** `true` when `incoming` is the same version as `stored` or a newer one. A push answer and a feed page can arrive in either order. */
  isNewer: (incoming: Item, stored: Item) => boolean
}

export const DISPLAY_MODELS_FEED: ItemFeed<'displayModels', SyncDisplayModel> = {
  name: 'display-models',
  category: 'display-model',
  changeSetKey: 'displayModels',
  isNewer: (incoming, stored) => incoming.revision >= stored.revision,
}

export const PROVIDERS_FEED: ItemFeed<'providers', SyncProvider> = {
  name: 'providers',
  category: 'provider',
  changeSetKey: 'providers',
  // ISO times of the server compare as strings.
  isNewer: (incoming, stored) => incoming.updatedAt >= stored.updatedAt,
}

/**
 * What the account holds of each item of one kind, as the feed and the write answers delivered it.
 *
 * `ready` turns on after the first run that read the feed to its end. Before that the mirror can lack items of the
 * account, so the feature reads the full list instead.
 */
export interface ItemMirrorRecord<Item> {
  ready: boolean
  items: Record<string, Item>
}

/** Where the mirror of each kind and account is stored. */
export interface ItemMirrorStore {
  get: <Item>(name: string, accountId: string) => Promise<ItemMirrorRecord<Item>>
  /** Reads, changes, and writes the record as one step, because the feed and the feature both write it. */
  update: <Item>(name: string, accountId: string, change: (record: ItemMirrorRecord<Item>) => ItemMirrorRecord<Item>) => Promise<void>
}

/** Keeps the newer copy of each item. */
export function mergeMirrorItems<Item extends { id: string }>(feed: Pick<ItemFeed<never, Item>, 'isNewer'>, current: Record<string, Item>, incoming: readonly Item[]) {
  const next = { ...current }
  for (const item of incoming) {
    const stored = next[item.id]
    if (!stored || feed.isNewer(item, stored))
      next[item.id] = item
  }
  return next
}

/**
 * The mirror of one kind for one account, as the feature reads and writes it.
 *
 * Use when:
 * - A feature has its own run and merge rules, and reads the account items from the mirror instead of a full list.
 *
 * Expects:
 * - `isCurrent` returns `false` after a sign-out or an account change, so an answer of the old account never reaches
 *   the mirror of the new one.
 */
export function createItemMirror<Key extends 'displayModels' | 'providers', Item extends { id: string }>(options: {
  feed: ItemFeed<Key, Item>
  store: ItemMirrorStore
  accountId: string
  isCurrent: () => boolean
}) {
  const { feed, store, accountId, isCurrent } = options
  return {
    /** The items of the account, or `undefined` before the mirror is complete. */
    async read(): Promise<Item[] | undefined> {
      const record = await store.get<Item>(feed.name, accountId)
      return record.ready ? Object.values(record.items) : undefined
    },
    /** Stores items that a full list or a write answer returned. */
    async put(items: readonly Item[]) {
      if (isCurrent())
        await store.update<Item>(feed.name, accountId, record => ({ ...record, items: mergeMirrorItems(feed, record.items, items) }))
    },
    /** The stored copy of one item, with the version of the server. */
    async get(id: string): Promise<Item | undefined> {
      return (await store.get<Item>(feed.name, accountId)).items[id]
    },
    /**
     * Drops an item that this device deleted, when the server answers a deletion without the item. Only the version
     * that the device read before the deletion goes: a newer version from the feed, for example a write of another
     * device after the deletion, stays. No version comes from the clock of this device.
     */
    async forget(id: string, known: Item | undefined) {
      if (!isCurrent())
        return
      await store.update<Item>(feed.name, accountId, (record) => {
        const stored = record.items[id]
        if (!stored || !known || !feed.isNewer(known, stored))
          return record
        const { [id]: _forgotten, ...items } = record.items
        return { ...record, items }
      })
    },
  }
}

/**
 * The part of the account sync for one kind of whole items.
 *
 * The feed fills the mirror of the kind, and the feature merges the mirror with its local items in its own run.
 * The engine reads the feed to its end before `push`, so the mirror holds each item of the account then.
 */
export function createItemMirrorKind<Key extends 'displayModels' | 'providers', Item extends { id: string }>(options: {
  feed: ItemFeed<Key, Item>
  store: ItemMirrorStore
  /** The sync switch of the kind. */
  isEnabled: () => boolean
  /** Starts a run of the feature. The feed delivered a change, the mirror became complete, or local changes wait. */
  onChanged: () => void
  /**
   * The local changes that wait for the account. While any wait, each push starts the run of the feature, so a
   * failed upload goes again on the next run of the engine.
   */
  pending?: () => number
}): SyncKind {
  const { feed, store } = options
  /** A change of a feed page waits for the end of the read. A pushed event starts the run of the feature at once. */
  let changedSinceLastRun = false

  return {
    key: feed.name,
    categories: [feed.category],
    isEnabled: options.isEnabled,

    async apply(changes: SyncChangeSet, context: SyncRunContext, origin?: SyncApplyOrigin) {
      const items = (changes[feed.changeSetKey] ?? []) as unknown as Item[]
      if (items.length === 0 || !context.isCurrent())
        return
      let ready = false
      await store.update<Item>(feed.name, context.userId, (record) => {
        ready = record.ready
        return { ...record, items: mergeMirrorItems(feed, record.items, items) }
      })
      changedSinceLastRun = true
      // A pushed event ends no run of the engine, so the feature runs now. A page waits for the end of the read in
      // `push`: a later page can hold a deletion, and a run before it would send the deleted item again.
      if (ready && origin === 'event') {
        changedSinceLastRun = false
        options.onChanged()
      }
    },

    async push(context: SyncRunContext) {
      let becameReady = false
      await store.update<Item>(feed.name, context.userId, (record) => {
        becameReady = !record.ready
        return record.ready ? record : { ...record, ready: true }
      })
      const pending = options.pending?.() ?? 0
      if (changedSinceLastRun || becameReady || pending > 0) {
        changedSinceLastRun = false
        options.onChanged()
      }
      return { pending, refused: [] }
    },

    async reset(context: SyncRunContext) {
      await store.update<Item>(feed.name, context.userId, () => ({ ready: false, items: {} }))
    },
  }
}
