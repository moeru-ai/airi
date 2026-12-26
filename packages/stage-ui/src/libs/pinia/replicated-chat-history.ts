import type { StateTree } from 'pinia'

import { toRaw } from 'vue'

const historyRevisions = new WeakMap<readonly unknown[], number>()
const replyRevisions = new WeakMap<object, number>()
let nextRevision = 0

/**
 * Marks a follower's incoming chat histories without changing the synchronized state.
 * This mark describes where a copy came from. It does not prove a tool result.
 */
export function deserializeFollowerSnapshot(state: unknown): StateTree {
  if (!state || typeof state !== 'object' || Array.isArray(state))
    throw new TypeError('A synchronized Pinia state must deserialize to an object.')

  const snapshot = structuredClone(state) as StateTree
  const histories: unknown = snapshot.sessionMessages
  if (histories && typeof histories === 'object') {
    const revision = ++nextRevision
    for (const history of Object.values(histories)) {
      if (!Array.isArray(history))
        continue
      historyRevisions.set(history, revision)
      for (const row of history) {
        if (row?.role === 'assistant')
          replyRevisions.set(row, revision)
      }
    }
  }
  return snapshot
}

/** The follower must receive both the history and the reply in the same snapshot. */
export function replicaRevisionOf(history: readonly unknown[] | undefined, reply: object) {
  const revision = history && historyRevisions.get(toRaw(history))
  return revision === replyRevisions.get(toRaw(reply)) ? revision : undefined
}
