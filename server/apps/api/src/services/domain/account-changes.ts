import type { SyncCategory } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'

import { and, asc, eq, gt, inArray, lte, sql } from 'drizzle-orm'

import { accountChanges, accountSyncCursors } from '../../schemas/account-changes'

export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

/** The erasure list shares the memory category. A document ID cannot be empty. */
export const MEMORY_ERASURES_ENTITY_ID = ''

/** One changed item of an account. */
export interface AccountChange {
  category: SyncCategory
  entityId: string
  /** The chat of a message. */
  parentId?: string
}

/** The cursor of an account before and after one write. */
export interface RecordedChanges {
  fromCursor: number
  cursor: number
}

function uniqueChanges(changes: readonly AccountChange[]) {
  const byItem = new Map<string, AccountChange>()
  for (const change of changes)
    byItem.set(`${change.category}\u0000${change.entityId}`, change)
  return [...byItem.values()]
}

/**
 * Locks the cursor row of the account for the rest of the transaction, and creates the row of a new account.
 * A write that records changes for several accounts must lock them in one order. Call this in the order of `ownerId`.
 */
export async function lockAccountCursor(tx: Transaction, ownerId: string) {
  await tx.insert(accountSyncCursors).values({ ownerId }).onConflictDoNothing()
  const [row] = await tx
    .select({ cursor: accountSyncCursors.cursor, backfilledAt: accountSyncCursors.backfilledAt })
    .from(accountSyncCursors)
    .where(eq(accountSyncCursors.ownerId, ownerId))
    .for('update')
  return row
}

/**
 * Gives each changed item the next sequence number of the account, inside the transaction of the write.
 *
 * The row lock of the account holds until the transaction commits. So two writes of one account commit in the order of
 * their numbers, and a reader never sees a number before each lower number exists. A second change of one item
 * replaces the row of that item.
 *
 * @returns The cursor of the account before and after the write. Both are equal when `changes` is empty.
 */
export async function recordChanges(tx: Transaction, ownerId: string, changes: readonly AccountChange[]): Promise<RecordedChanges> {
  const { cursor: fromCursor } = await lockAccountCursor(tx, ownerId)
  const items = uniqueChanges(changes)
  if (items.length === 0)
    return { fromCursor, cursor: fromCursor }

  const cursor = fromCursor + items.length
  await tx.update(accountSyncCursors).set({ cursor }).where(eq(accountSyncCursors.ownerId, ownerId))

  // Postgres takes at most 65535 parameters for one statement. Each row has five.
  for (let start = 0; start < items.length; start += 5000) {
    await tx.insert(accountChanges)
      .values(items.slice(start, start + 5000).map((change, index) => ({
        ownerId,
        seq: fromCursor + start + index + 1,
        category: change.category,
        entityId: change.entityId,
        parentId: change.parentId ?? null,
      })))
      .onConflictDoUpdate({
        target: [accountChanges.ownerId, accountChanges.category, accountChanges.entityId],
        set: { seq: sql`excluded.seq`, parentId: sql`excluded.parent_id` },
      })
  }

  return { fromCursor, cursor }
}

/** One page of the change rows of an account, in the order of their numbers. */
export async function readChanges(tx: Transaction, ownerId: string, options: { since: number, upTo: number, limit: number, categories?: readonly SyncCategory[] }) {
  return tx
    .select({ seq: accountChanges.seq, category: accountChanges.category, entityId: accountChanges.entityId, parentId: accountChanges.parentId })
    .from(accountChanges)
    .where(and(
      eq(accountChanges.ownerId, ownerId),
      gt(accountChanges.seq, options.since),
      lte(accountChanges.seq, options.upTo),
      options.categories ? inArray(accountChanges.category, [...options.categories]) : undefined,
    ))
    .orderBy(asc(accountChanges.seq))
    .limit(options.limit)
}

/** Removes the change rows and the cursor of a deleted account. */
export async function deleteAccountChanges(db: Database, ownerId: string) {
  await db.transaction(async (tx) => {
    await tx.delete(accountChanges).where(eq(accountChanges.ownerId, ownerId))
    await tx.delete(accountSyncCursors).where(eq(accountSyncCursors.ownerId, ownerId))
  })
}
