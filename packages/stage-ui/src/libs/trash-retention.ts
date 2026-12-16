import type { TrashItem } from '../types/trash'

import { addDays, differenceInHours } from 'date-fns'

/** The recycle bin keeps a deleted item for this many days. Then it deletes the item for good. */
export const TRASH_RETENTION_DAYS = 7

/** The time after which the recycle bin deletes the item for good. */
export function trashExpiresAt(item: Pick<TrashItem, 'deletedAt'>) {
  return addDays(item.deletedAt, TRASH_RETENTION_DAYS)
}

/** Days until the item is deleted for good, rounded up. A started day counts as a whole day. */
export function trashDaysLeft(item: Pick<TrashItem, 'deletedAt'>, now = Date.now()) {
  return Math.max(0, Math.ceil(differenceInHours(trashExpiresAt(item), now) / 24))
}
