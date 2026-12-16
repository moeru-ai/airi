import type { AiriCard } from './airiCard'

/**
 * The content that each kind of deleted item keeps in the recycle bin of this device.
 * Add a kind here to make it deletable through the recycle bin.
 */
export interface TrashPayloads {
  /** A character card. Its chats and memories stay in their own stores, hidden, until the card is restored or purged. */
  character: AiriCard
}

export type TrashKind = keyof TrashPayloads

/** One deleted item that the owner can restore until the retention ends. */
export interface TrashItem<K extends TrashKind = TrashKind> {
  kind: K
  /** The id that the item had before the deletion. A restore gives it back this id. */
  itemId: string
  /** The name that the recycle bin lists. */
  name: string
  /** Unix time in milliseconds. */
  deletedAt: number
  payload: TrashPayloads[K]
}
