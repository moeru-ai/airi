import type { ChatSessionMeta } from '../../types/chat-session'

/**
 * Whether a session never leaves this device. A hidden task session, the space of a recipe, and a scene session belong
 * to work on one device. Another device would show a scene as a conversation of the owner.
 */
export function staysOnDevice(meta: Pick<ChatSessionMeta, 'hidden' | 'recipeId' | 'bindings'>) {
  return Boolean(meta.hidden || meta.recipeId || meta.bindings?.length)
}

/**
 * Whether the chat sync from before the account sync keeps a session on this device.
 *
 * NOTICE:
 * That sync takes one request for each chat, and an import from another AI app can hold some thousand chats, so it
 * also keeps imported sessions. The account sync sends them as each other session.
 * Source: docs/ai/adr/2026-12-06-account-sync.md, section 3.
 * Removal condition: the removal of the `account-sync` flag. `staysOnDevice` replaces this function then.
 */
export function staysLocal(meta: Pick<ChatSessionMeta, 'hidden' | 'recipeId' | 'bindings' | 'imported'>) {
  return staysOnDevice(meta) || Boolean(meta.imported)
}
