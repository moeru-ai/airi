import type { ChatSessionMeta } from '../../types/chat-session'

/**
 * Whether a session stays on this device. Cloud chats carry no task status and no scene bindings, so a hidden task session or a scene session never syncs.
 * Otherwise another device adopts a scene as an owner conversation.
 *
 * A session of an import from another AI app stays local until the batch import route stored it. The normal path
 * creates one chat for each request and stamps each message with the upload time, so it must not take such a session.
 * After the upload the session has a cloud chat id, and it syncs like each other session.
 */
export function staysLocal(meta: Pick<ChatSessionMeta, 'hidden' | 'recipeId' | 'bindings' | 'imported' | 'cloudChatId'>) {
  return Boolean(meta.hidden || meta.recipeId || meta.bindings?.length || (meta.imported && !meta.cloudChatId))
}
