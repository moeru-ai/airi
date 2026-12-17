import type { SyncChangesEvent } from '@proj-airi/server-sdk-shared'

import type { ChatSyncOutcome } from '../../services/domain/chats'
import type { ChatWsRuntime } from './runtime'

import { Buffer } from 'node:buffer'

/**
 * A pushed event with more content than this carries only its cursors, and the client reads the feed.
 * Redis Pub/Sub and each socket then carry a small event for a large write, for example the upload of an imported history.
 */
export const SYNC_PUSH_MAX_CONTENT_BYTES = 64 * 1024

/** Leaves the content out of an event that is too large for a push. The cursors stay, so the client finds the gap rule unchanged. */
export function boundSyncChangesEvent(event: Required<SyncChangesEvent>, maxBytes = SYNC_PUSH_MAX_CONTENT_BYTES): SyncChangesEvent {
  if (Buffer.byteLength(JSON.stringify(event.changes)) <= maxBytes)
    return event
  return { fromCursor: event.fromCursor, cursor: event.cursor }
}

/** Sends the cursors of a committed write without its content, so the devices read the feed. For data with secrets. */
export function publishSyncCursors(runtime: ChatWsRuntime, userId: string, event: Pick<SyncChangesEvent, 'fromCursor' | 'cursor'>) {
  const bounded = { fromCursor: event.fromCursor, cursor: event.cursor }
  runtime.registry.emitSyncChanges(userId, bounded)
  runtime.broadcast.publishSyncChanges(userId, bounded)
}

/** Sends one committed write of an account to its devices: on this instance at once, and on the others through Redis. */
export function publishSyncPush(runtime: ChatWsRuntime, userId: string, event: Required<SyncChangesEvent>) {
  const bounded = boundSyncChangesEvent(event)
  runtime.registry.emitSyncChanges(userId, bounded)
  runtime.broadcast.publishSyncChanges(userId, bounded)
}

/**
 * Sends what a committed chat write gives to the devices of its users: on this instance at once, and on the other
 * instances through Redis Pub/Sub.
 *
 * A lost event loses no data. A client finds the gap at its next event, or reads the feed on its timer.
 */
export function publishChatSyncOutcome(runtime: ChatWsRuntime, outcome: ChatSyncOutcome) {
  for (const { userId, event, withoutContent } of outcome.pushes) {
    if (withoutContent) {
      const bounded = { fromCursor: event.fromCursor, cursor: event.cursor }
      runtime.registry.emitSyncChanges(userId, bounded)
      runtime.broadcast.publishSyncChanges(userId, bounded)
      continue
    }
    publishSyncPush(runtime, userId, event)
  }

  for (const { userIds, payload } of outcome.newMessages) {
    for (const userId of userIds) {
      runtime.registry.emitNewMessages(userId, null, payload)
      runtime.broadcast.publish(userId, payload)
    }
  }
}
