import type { SyncChangesEvent } from '@proj-airi/server-sdk-shared'

import type { ChatBroadcastPayload } from '../../utils/chat-broadcast'

/** How one websocket connection receives the events of its user. */
export interface ChatConnectionEmitters {
  /** Sends `chat:new-messages`. */
  newMessages: (payload: ChatBroadcastPayload) => void
  /** Sends `sync:changes`. */
  syncChanges: (event: SyncChangesEvent) => void
}

interface ChatConnection extends ChatConnectionEmitters {
  /** `true` after the client asked for `sync:changes`. Such a connection gets no `chat:new-messages`. */
  sync: boolean
}

/**
 * In-process websocket connection registry keyed by authenticated user id.
 */
export interface ChatConnectionRegistry {
  /** Adds one websocket connection for the user. */
  add: (userId: string, connectionId: string, emitters: ChatConnectionEmitters) => void
  /** Removes one websocket connection and deletes the user bucket when empty. */
  remove: (userId: string, connectionId: string) => void
  /** Returns whether this process still has local connections for the user. */
  hasUser: (userId: string) => boolean
  /** Counts all local websocket connections across users for metrics export. */
  activeCount: () => number
  /** Switches one connection from `chat:new-messages` to `sync:changes`. */
  subscribeSync: (userId: string, connectionId: string) => void
  /** Emits `chat:new-messages` to the local devices of the user that did not ask for `sync:changes`, except an optional sender. */
  emitNewMessages: (userId: string, excludeConnectionId: string | null, payload: ChatBroadcastPayload) => void
  /** Emits `sync:changes` to the local devices of the user that asked for it. */
  emitSyncChanges: (userId: string, event: SyncChangesEvent) => void
}

/**
 * Creates a local connection registry for chat websocket peers.
 *
 * Use when:
 * - A chat websocket runtime needs local device fanout.
 * - Engagement metrics need an active connection count.
 *
 * Expects:
 * - Contexts belong to the same process and are removed on disconnect.
 *
 * Returns:
 * - A mutable registry scoped to one chat websocket runtime.
 */
export function createChatConnectionRegistry(): ChatConnectionRegistry {
  const userConnections = new Map<string, Map<string, ChatConnection>>()

  return {
    add(userId, connectionId, emitters) {
      let conns = userConnections.get(userId)
      if (!conns) {
        conns = new Map()
        userConnections.set(userId, conns)
      }
      conns.set(connectionId, { ...emitters, sync: false })
    },

    remove(userId, connectionId) {
      const conns = userConnections.get(userId)
      if (!conns)
        return
      conns.delete(connectionId)
      if (conns.size === 0)
        userConnections.delete(userId)
    },

    hasUser(userId) {
      return userConnections.has(userId)
    },

    activeCount() {
      let total = 0
      for (const conns of userConnections.values())
        total += conns.size
      return total
    },

    subscribeSync(userId, connectionId) {
      const connection = userConnections.get(userId)?.get(connectionId)
      if (connection)
        connection.sync = true
    },

    emitNewMessages(userId, excludeConnectionId, payload) {
      for (const [connectionId, connection] of userConnections.get(userId) ?? []) {
        if (connectionId !== excludeConnectionId && !connection.sync)
          connection.newMessages(payload)
      }
    },

    emitSyncChanges(userId, event) {
      for (const connection of userConnections.get(userId)?.values() ?? []) {
        if (connection.sync)
          connection.syncChanges(event)
      }
    },
  }
}
