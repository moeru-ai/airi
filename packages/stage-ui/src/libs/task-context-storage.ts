import type { ChatSessionMeta } from '../types/chat-session'

import * as v from 'valibot'

/** Sidecars store task metadata and source references, not message records. */
export const TASK_CONTEXT_STORAGE_PREFIX = 'airi.experimental.task-context.v1:'

export const taskScopeMarkerSchema = v.strictObject({
  version: v.literal(1),
  key: v.pipe(v.string(), v.minLength(1)),
  incarnation: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  enabled: v.boolean(),
})

export type TaskContextOwner = Pick<ChatSessionMeta, 'userId' | 'characterId' | 'createdAt'>

export function taskContextOwner({ userId, characterId, createdAt }: TaskContextOwner): TaskContextOwner {
  return { userId, characterId, createdAt }
}

export function taskContextStorageKey({ actor, sessionId, createdAt }: { actor: string, sessionId: string, createdAt: number }) {
  return TASK_CONTEXT_STORAGE_PREFIX + JSON.stringify([actor, sessionId, createdAt])
}

export function sessionTaskContextKey(sessionId: string, { userId, characterId, createdAt }: TaskContextOwner) {
  return taskContextStorageKey({ actor: JSON.stringify([userId, characterId]), sessionId, createdAt })
}
