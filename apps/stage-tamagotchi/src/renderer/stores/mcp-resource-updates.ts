import type { Eventa } from '@moeru/eventa'
import type { ChatSessionMeta } from '@proj-airi/stage-ui/types/chat-session'

import type { McpResourceSubscriptionTarget, McpResourceUpdate } from '../../shared/eventa/mcp-resources'

import { defineInvokeHandler } from '@moeru/eventa'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { defineStore } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import * as v from 'valibot'

import {
  electronMcpResourceReleaseSessions,
  electronMcpResourceStageReady,
  electronMcpResourceSubscribe,
  electronMcpResourceSubscriptionEnded,
  electronMcpResourceUpdated,
  mcpResourceKey,
  mcpResourceUpdateSchema,
} from '../../shared/eventa/mcp-resources'

/** The newest update of one resource for one conversation. */
export interface ConversationResourceUpdate extends McpResourceSubscriptionTarget {
  contents: McpResourceUpdate['contents']
  revision: McpResourceUpdate['revision']
}

/**
 * Only the owner's own open conversation can follow a resource. A scene, a background task, and a hidden branch get no
 * outside data, and an archived conversation is read-only.
 */
function canFollow(meta: ChatSessionMeta) {
  return !meta.bindings?.length && !meta.recipeId && !meta.hidden && meta.archivedAt === undefined
}

/**
 * Receives MCP resource updates for conversations. Only the Stage of the main window calls `start`.
 * It stores the updates and starts no reply.
 */
export const useMcpResourceUpdatesStore = defineStore('mcp-resource-updates', () => {
  const chatSession = useChatSessionStore()
  const context = useElectronEventaContext()
  const subscribeInMain = useElectronEventaInvoke(electronMcpResourceSubscribe)
  const releaseSessions = useElectronEventaInvoke(electronMcpResourceReleaseSessions)
  const reportStageReady = useElectronEventaInvoke(electronMcpResourceStageReady)

  const followerIds = computed(() => new Set(Object.values(chatSession.sessionMetas).filter(canFollow).map(meta => meta.sessionId)))
  const updates = shallowRef<ReadonlyMap<string, ConversationResourceUpdate>>(new Map())
  let cleanupHandlers: Array<() => void> = []

  /** Makes a conversation follow a resource. Any window can call it. */
  async function subscribe(target: McpResourceSubscriptionTarget) {
    if (!followerIds.value.has(target.sessionId))
      throw new Error('This conversation cannot follow a resource.')
    await subscribeInMain(target)
  }

  function receive({ serverName, uri, contents, revision, sessionIds }: McpResourceUpdate) {
    const received = sessionIds
      .filter(sessionId => followerIds.value.has(sessionId))
      .map(sessionId => [mcpResourceKey(serverName, uri, sessionId), { serverName, uri, sessionId, contents, revision }] as const)
      // Main repeats a change when its receipt was lost. A consumer must not see that change as new.
      .filter(([key]) => updates.value.get(key)?.revision !== revision)
    if (received.length > 0)
      updates.value = new Map([...updates.value, ...received])
    return { goneSessionIds: sessionIds.filter(sessionId => !followerIds.value.has(sessionId)) }
  }

  function removeUpdates(keys?: string[]) {
    if (!keys) {
      updates.value = new Map()
      return
    }
    if (!keys.some(key => updates.value.has(key)))
      return
    const remaining = new Map(updates.value)
    for (const key of keys)
      remaining.delete(key)
    updates.value = remaining
  }

  function handleResourceUpdate(input: unknown) {
    return receive(v.parse(mcpResourceUpdateSchema, input))
  }

  function handleSubscriptionEnded({ body }: Eventa<McpResourceSubscriptionTarget>) {
    if (body)
      removeUpdates([mcpResourceKey(body.serverName, body.uri, body.sessionId)])
  }

  function releaseRemovedFollowers(current: Set<string>, previous: Set<string>) {
    const sessionIds = [...previous].filter(sessionId => !current.has(sessionId))
    if (sessionIds.length === 0)
      return

    const keys = [...updates.value]
      .filter(([, update]) => !current.has(update.sessionId))
      .map(([key]) => key)
    removeUpdates(keys)
    // If this call fails, the receipt of the next update names the conversation as gone.
    releaseSessions({ sessionIds }).catch(error => console.warn('[mcp] Failed to end the subscriptions of closed conversations:', error))
  }

  /**
   * Starts to receive updates. Call it after the conversations load. Before that, each conversation looks deleted, and
   * Main would end its subscriptions.
   */
  async function start() {
    if (cleanupHandlers.length > 0)
      return

    cleanupHandlers = [
      defineInvokeHandler(context.value, electronMcpResourceUpdated, handleResourceUpdate),
      context.value.on(electronMcpResourceSubscriptionEnded, handleSubscriptionEnded),
      // The list also changes when account sync deletes a conversation.
      watch(followerIds, releaseRemovedFollowers),
    ]
    await reportStageReady()
  }

  function dispose() {
    cleanupHandlers.splice(0).forEach(cleanup => cleanup())
    removeUpdates()
  }

  return { updates, subscribe, start, dispose }
})
