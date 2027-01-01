import { prefixStorage } from 'unstorage'

import { storage } from '../storage'

/** What a call of a card script sent and got back, as the record under the card shows it. */
export interface CardCallDetails {
  args?: unknown
  result?: unknown
  error?: string
}

const records = prefixStorage(storage, 'card-calls')
const keyOf = (sessionId: string, callId: string) => `${sessionId}:${callId}`

/**
 * The arguments and the results of the calls that card scripts made. They can hold private output of this computer, so
 * they stay on the device, and the account sync carries only the name and the state of each call (see `ChatPartCall`).
 * They leave with their chat, or when newer calls take their place in the record.
 */
export const cardCallsRepo = {
  async set(sessionId: string, callId: string, details: CardCallDetails) {
    await records.setItemRaw(keyOf(sessionId, callId), details)
  },
  /** The details of each call, in the order of `callIds`. A call of another device has none. */
  list(sessionId: string, callIds: readonly string[]) {
    return Promise.all(callIds.map(callId => records.getItemRaw<CardCallDetails>(keyOf(sessionId, callId))))
  },
  /** Deletes the details of calls that left the record of their card. */
  async delete(sessionId: string, callIds: readonly string[]) {
    await Promise.all(callIds.map(callId => records.removeItem(keyOf(sessionId, callId))))
  },
  /** Deletes the details of a chat. */
  async deleteSession(sessionId: string) {
    await records.clear(keyOf(sessionId, ''))
  },
}
