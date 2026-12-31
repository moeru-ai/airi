import { defineEventa, defineInvokeEventa } from '@moeru/eventa'

import * as v from 'valibot'

/**
 * The most characters that the text of one resource can have.
 *
 * Each update can become model input and stays in the history of the conversation, so it follows the output limit of
 * one Terminal stream (`TERMINAL_OUTPUT_MAX_CHARS` in computer-use-mcp). A larger resource is refused, not cut,
 * because a cut JSON status can state something else.
 */
const maxTextLength = 16_384

function textLengthOf(contents: { text: string }[]) {
  return contents.reduce((total, content) => total + content.text.length, 0)
}

/** The text of one resource, as Main reads it and as the Stage receives it. */
export const mcpResourceContentsSchema = v.pipe(
  v.array(v.object({
    uri: v.string(),
    mimeType: v.optional(v.string()),
    text: v.string(),
  })),
  v.minLength(1, 'The resource has no content.'),
  v.check(
    contents => textLengthOf(contents) <= maxTextLength,
    issue => `The resource has ${textLengthOf(issue.input)} characters. The limit is ${maxTextLength}.`,
  ),
)

/** The newest text of one resource, for each conversation that follows it. */
export const mcpResourceUpdateSchema = v.strictObject({
  serverName: v.string(),
  /** The URI of the subscription. A read can return contents with other URIs. */
  uri: v.string(),
  contents: mcpResourceContentsSchema,
  /**
   * Identifies one change. A retry of the same change repeats it, so the Stage can ignore a change that it already has.
   * The contents cannot show that, because a resource can return to an earlier text.
   */
  revision: v.pipe(v.number(), v.integer()),
  sessionIds: v.array(v.string()),
})
export type McpResourceUpdate = v.InferOutput<typeof mcpResourceUpdateSchema>

export const mcpResourceReceiptSchema = v.strictObject({
  /** The conversations that can no longer follow a resource. Main ends their subscriptions. */
  goneSessionIds: v.array(v.string()),
})
export type McpResourceReceipt = v.InferOutput<typeof mcpResourceReceiptSchema>

export interface McpResourceDescriptor {
  serverName: string
  uri: string
  name: string
  title?: string
  description?: string
  mimeType?: string
  /** The raw size that the server states. It is a hint, because a read can return another size. */
  sizeBytes?: number
}

/** Main shares a resource across conversations. The Stage adds the conversation ID to isolate cached updates. */
export function mcpResourceKey(...parts: [serverName: string, uri: string, sessionId?: string]) {
  return JSON.stringify(parts)
}

/** Two servers can use the same URI, so the server name is part of the identity. */
export interface McpResourceSubscriptionTarget {
  serverName: string
  uri: string
  sessionId: string
}

export interface McpResourceSubscriptionStatus {
  serverName: string
  uri: string
  sessionIds: string[]
  /** `suspended` means that the server has no active subscription. The next successful server restart resumes it. */
  state: 'active' | 'suspended'
  /** Why the last subscribe, read, or delivery failed. A later success clears it. */
  lastError?: string
}

export const electronMcpResourcesList = defineInvokeEventa<McpResourceDescriptor[], { serverName: string }>('eventa:invoke:electron:mcp:resources:list')
export const electronMcpResourceSubscribe = defineInvokeEventa<void, McpResourceSubscriptionTarget>('eventa:invoke:electron:mcp:resources:subscribe')
export const electronMcpResourceUnsubscribe = defineInvokeEventa<void, McpResourceSubscriptionTarget>('eventa:invoke:electron:mcp:resources:unsubscribe')
export const electronMcpResourceSubscriptionsList = defineInvokeEventa<McpResourceSubscriptionStatus[]>('eventa:invoke:electron:mcp:resources:list-subscriptions')

/** The Stage can take updates now. Main then sends each update that an earlier page did not take. */
export const electronMcpResourceStageReady = defineInvokeEventa<void>('eventa:invoke:electron:mcp:resources:stage-ready')
/** These conversations can no longer follow a resource, for example after a deletion. */
export const electronMcpResourceReleaseSessions = defineInvokeEventa<void, { sessionIds: string[] }>('eventa:invoke:electron:mcp:resources:release-sessions')
/** Main sends this only to the Stage of the main window. The receipt confirms that the Stage has the update. */
export const electronMcpResourceUpdated = defineInvokeEventa<McpResourceReceipt, McpResourceUpdate>('eventa:invoke:electron:mcp:resources:updated')
/** Main tells the Stage which conversation stopped following a resource. */
export const electronMcpResourceSubscriptionEnded = defineEventa<McpResourceSubscriptionTarget>('eventa:event:electron:mcp:resources:subscription-ended')
