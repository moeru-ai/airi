import type { Client } from '@modelcontextprotocol/sdk/client/index.js'

import type { ElectronMcpServerConfig } from '../../../../shared/eventa'
import type { McpResourceDescriptor, McpResourceReceipt, McpResourceSubscriptionStatus, McpResourceSubscriptionTarget, McpResourceUpdate } from '../../../../shared/eventa/mcp-resources'

import { errorMessageFromUnknown } from '@proj-airi/stage-shared'
import { isEqual, retry } from 'es-toolkit'

import * as v from 'valibot'

import { mcpResourceContentsSchema, mcpResourceKey } from '../../../../shared/eventa/mcp-resources'

const requestTimeoutMsec = 10_000
const listTimeoutMsec = 15_000
const requestOptions = { timeout: requestTimeoutMsec }

/**
 * A server reports each change once, so a failed read or delivery needs its own retry.
 * The values follow the default reconnection of the MCP SDK (`DEFAULT_STREAMABLE_HTTP_RECONNECTION_OPTIONS`).
 */
const deliveryRetry = {
  retries: 2,
  delay: (attempt: number) => 1_000 * 1.5 ** attempt,
}

/** One live connection. A restart makes a new one, so work of the old connection compares unequal and stops. */
interface Connection {
  serverName: string
  client: Client
  config: ElectronMcpServerConfig
  /** The last subscribe or unsubscribe request of each URI. Requests of one URI run in order. */
  requests: Map<string, Promise<void>>
}

interface Change {
  contents: McpResourceUpdate['contents']
  revision: number
  /** Only the original recipients can receive a retry. Leaving removes a recipient until the next change. */
  pendingRecipients: Set<string>
}

interface Subscription {
  serverName: string
  uri: string
  /** The server config at the subscription. Another config under the same name can be another server. */
  config: ElectronMcpServerConfig
  sessionIds: Set<string>
  /** Present only while the server has this subscription. */
  connection?: Connection
  /** A failed resume removes only the conversations that joined during that attempt. */
  setup?: { promise: Promise<void>, joined: string[] }
  /** Notifications and reconnects queue one read of the latest text. */
  updateQueued: boolean
  /** After retries run out, the next Stage ready event can restart delivery. */
  retryPending: boolean
  delivering: boolean
  /** The last change: the text at the subscription, or the text of the last delivery. */
  change?: Change
  lastError?: string
}

/** The server answered, but AIRI cannot accept the content. Another read of the same content cannot succeed. */
class UnacceptableContentError extends Error {}

function assertSupportsSubscriptions({ client, serverName }: Connection) {
  // The SDK checks this capability only with `enforceStrictCapabilities`, which changes every request of the client.
  if (!client.getServerCapabilities()?.resources?.subscribe)
    throw new Error(`The MCP server "${serverName}" does not support resource subscriptions.`)
}

async function readContents({ client }: Connection, uri: string) {
  const { contents } = await client.readResource({ uri }, requestOptions)
  if (contents.some(content => !('text' in content)))
    throw new UnacceptableContentError('The resource has binary content. AIRI accepts only text.')
  const parsed = v.safeParse(mcpResourceContentsSchema, contents)
  if (!parsed.success)
    throw new UnacceptableContentError(parsed.issues[0].message)
  return parsed.output
}

/**
 * Follows MCP resources for conversations, in memory until the app closes.
 *
 * Each subscription has one loop that reads and delivers the latest text.
 * Updates during a read, a missing Stage, and a server restart all use this loop.
 *
 * The MCP manager owns the connections. It reports each one with {@link connect} and {@link disconnect}.
 */
export class McpResourceSubscriptions {
  private readonly endedListeners = new Set<(target: McpResourceSubscriptionTarget) => void>()
  private readonly connections = new Map<string, Connection>()
  private readonly subscriptions = new Map<string, Subscription>()
  /** Counts the ready reports of the Stage. A delivery to an earlier page then retries on the current page. */
  private stageGeneration = 0
  private lastRevision = 0

  constructor(private readonly deliver: (update: McpResourceUpdate) => Promise<McpResourceReceipt>) {}

  onSubscriptionEnded(listener: (target: McpResourceSubscriptionTarget) => void) {
    this.endedListeners.add(listener)
    return () => this.endedListeners.delete(listener)
  }

  /** Returns before subscriptions resume. Each subscription records a failed resume in `lastError`. */
  connect(serverName: string, client: Client, config: ElectronMcpServerConfig) {
    const connection: Connection = { serverName, client, config, requests: new Map() }
    this.connections.set(serverName, connection)
    for (const subscription of this.subscriptions.values()) {
      if (subscription.serverName === serverName)
        this.trackSetup(subscription, connection, 'resume').catch(() => {})
    }
  }

  /** Suspends the subscriptions of a closed connection. A report about a replaced connection has no effect. */
  disconnect(serverName: string, client: Client) {
    const connection = this.connections.get(serverName)
    if (connection?.client !== client)
      return
    this.connections.delete(serverName)
    for (const subscription of this.subscriptions.values()) {
      if (subscription.connection === connection)
        subscription.connection = undefined
    }
  }

  /** A name can refer to a different server after a config change, so subscriptions require an exact config match. */
  retainServers(servers: Record<string, ElectronMcpServerConfig>) {
    for (const subscription of this.subscriptions.values()) {
      const config = servers[subscription.serverName]
      if (!config || config.enabled === false || !isEqual(config, subscription.config))
        this.release(subscription)
    }
  }

  /** Handles `notifications/resources/updated`. The notification has no text and names no conversation. */
  markUpdated(serverName: string, client: Client, uri: string) {
    if (this.connections.get(serverName)?.client !== client)
      return
    const subscription = this.subscriptions.get(mcpResourceKey(serverName, uri))
    if (!subscription)
      return
    subscription.updateQueued = true
    void this.deliverNewest(subscription)
  }

  /** Lists the resources that a conversation can follow. It rejects for a server without subscriptions. */
  async listResources(serverName: string): Promise<McpResourceDescriptor[]> {
    const connection = this.connectionOf(serverName)
    assertSupportsSubscriptions(connection)
    // One deadline covers every page, so a server that repeats its cursor cannot keep the request open.
    const signal = AbortSignal.timeout(listTimeoutMsec)
    const resources: McpResourceDescriptor[] = []
    let cursor: string | undefined
    do {
      signal.throwIfAborted()
      const page = await connection.client.listResources({ cursor }, { ...requestOptions, signal })
      resources.push(...page.resources.map(({ uri, name, title, description, mimeType, size }) =>
        ({ serverName, uri, name, title, description, mimeType, sizeBytes: size })))
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return resources
  }

  /**
   * Makes a conversation follow a resource. This does not send the current text. A conversation that joins while a
   * change is read can receive that change.
   * It rejects when the server refuses, or when AIRI cannot accept the current text. The conversation then does not
   * follow the resource, and other conversations keep their suspended subscription.
   */
  async subscribe({ serverName, uri, sessionId }: McpResourceSubscriptionTarget) {
    const connection = this.connectionOf(serverName)
    assertSupportsSubscriptions(connection)

    const existing = this.subscriptions.get(mcpResourceKey(serverName, uri))
    if (existing) {
      const pending = this.ensureSubscribed(existing, connection)
      if (!existing.sessionIds.has(sessionId)) {
        existing.sessionIds.add(sessionId)
        existing.setup?.joined.push(sessionId)
      }
      return pending
    }

    const subscription: Subscription = {
      serverName,
      uri,
      config: connection.config,
      sessionIds: new Set([sessionId]),
      updateQueued: false,
      retryPending: false,
      delivering: false,
    }
    this.subscriptions.set(mcpResourceKey(serverName, uri), subscription)
    return this.trackSetup(subscription, connection, 'initial')
  }

  unsubscribe({ serverName, uri, sessionId }: McpResourceSubscriptionTarget) {
    const subscription = this.subscriptions.get(mcpResourceKey(serverName, uri))
    if (subscription)
      this.release(subscription, [sessionId])
  }

  releaseSessions(sessionIds: string[]) {
    for (const subscription of this.subscriptions.values())
      this.release(subscription, sessionIds)
  }

  /** Delivers what an earlier page of the Stage did not confirm. */
  stageReady() {
    this.stageGeneration += 1
    for (const subscription of this.subscriptions.values())
      void this.deliverNewest(subscription)
  }

  list(): McpResourceSubscriptionStatus[] {
    return [...this.subscriptions.values()].map(({ serverName, uri, sessionIds, connection, lastError }) => ({
      serverName,
      uri,
      sessionIds: [...sessionIds],
      state: connection ? 'active' : 'suspended',
      lastError,
    }))
  }

  private connectionOf(serverName: string) {
    const connection = this.connections.get(serverName)
    if (!connection)
      throw new Error(`The MCP server "${serverName}" is not running.`)
    return connection
  }

  /** Whether the subscription still exists. A later subscription to the same resource is another object. */
  private isCurrent(subscription: Subscription) {
    return this.subscriptions.get(mcpResourceKey(subscription.serverName, subscription.uri)) === subscription
  }

  private ensureSubscribed(subscription: Subscription, connection: Connection) {
    if (subscription.setup)
      return subscription.setup.promise

    if (subscription.connection)
      return

    return this.trackSetup(subscription, connection, 'resume')
  }

  /** Shares a subscribe request with the conversations that join before it ends. */
  private async trackSetup(subscription: Subscription, connection: Connection, kind: 'initial' | 'resume') {
    const promise = kind === 'initial' ? this.setUp(subscription, connection) : this.resubscribe(subscription, connection)
    subscription.setup = { promise, joined: [] }
    try {
      await promise
    }
    catch (error) {
      if (subscription.setup?.promise === promise) {
        if (kind === 'initial')
          this.release(subscription)
        else
          this.release(subscription, subscription.setup.joined)
      }
      throw error
    }
    finally {
      // A restart can replace this setup with the one of the new connection.
      if (subscription.setup?.promise === promise)
        subscription.setup = undefined
    }
  }

  private async setUp(subscription: Subscription, connection: Connection) {
    await this.request(connection, subscription.uri, 'subscribe')
    // The read comes after the subscription, so no change is lost between them. It also checks the text early.
    const contents = await readContents(connection, subscription.uri)
    this.activate(subscription, connection)
    subscription.change = {
      contents,
      revision: ++this.lastRevision,
      pendingRecipients: new Set(subscription.updateQueued ? subscription.sessionIds : undefined),
    }
    void this.deliverNewest(subscription)
  }

  private async resubscribe(subscription: Subscription, connection: Connection) {
    try {
      assertSupportsSubscriptions(connection)
      await this.request(connection, subscription.uri, 'subscribe')
      this.activate(subscription, connection)
    }
    catch (error) {
      if (this.connections.get(connection.serverName) === connection)
        subscription.lastError = errorMessageFromUnknown(error)
      throw error
    }
    subscription.lastError = undefined
    // The resource can change while the server is away, and no notification reports that.
    subscription.updateQueued = true
    void this.deliverNewest(subscription)
  }

  private activate(subscription: Subscription, connection: Connection) {
    if (!this.isCurrent(subscription))
      throw new Error('The subscription ended before the server confirmed it.')
    if (this.connections.get(connection.serverName) !== connection)
      throw new Error('The MCP connection closed.')
    subscription.connection = connection
  }

  private release(subscription: Subscription, sessionIds: Iterable<string> = subscription.sessionIds) {
    if (!this.isCurrent(subscription))
      return
    const { serverName, uri, change } = subscription
    for (const sessionId of sessionIds) {
      if (!subscription.sessionIds.delete(sessionId))
        continue
      change?.pendingRecipients.delete(sessionId)
      for (const listener of this.endedListeners)
        listener({ serverName, uri, sessionId })
    }
    if (subscription.sessionIds.size === 0)
      this.end(subscription)
  }

  private end(subscription: Subscription) {
    this.subscriptions.delete(mcpResourceKey(subscription.serverName, subscription.uri))
    subscription.connection = undefined
    // A subscribe request can still wait for its answer. The requests run in order, so this one always follows it.
    const connection = this.connections.get(subscription.serverName)
    // The subscription is gone here already. If the server refuses, its later notifications have no target.
    if (connection)
      void this.request(connection, subscription.uri, 'unsubscribe').catch(() => {})
  }

  /** Sends a subscribe or unsubscribe request after the earlier requests of the same URI. */
  private request({ client, requests }: Connection, uri: string, action: 'subscribe' | 'unsubscribe') {
    const send = async () => {
      // NOTICE:
      // SDK v1 supports MCP 2025-11-25 resources/subscribe and resources/unsubscribe.
      // MCP 2026-07-28 replaces both with subscriptions/listen, which SDK v1 lacks.
      // Source/context: https://modelcontextprotocol.io/specification/2026-07-28/changelog (SEP-2575)
      // Removal condition: AIRI uses SDK v2 and selects the method from the negotiated protocol version.
      if (action === 'subscribe')
        await client.subscribeResource({ uri }, requestOptions)
      else
        await client.unsubscribeResource({ uri }, requestOptions)
    }
    const request = (requests.get(uri) ?? Promise.resolve()).then(send, send)
    requests.set(uri, request)
    return request.finally(() => {
      if (requests.get(uri) === request)
        requests.delete(uri)
    })
  }

  /** Reads and delivers until the conversations know the newest text. One loop runs for each subscription. */
  private async deliverNewest(subscription: Subscription) {
    if (subscription.delivering)
      return
    subscription.delivering = true
    try {
      while (subscription.connection && (subscription.updateQueued || subscription.retryPending)) {
        const { connection } = subscription
        const { stageGeneration } = this
        try {
          await retry(() => this.deliverOnce(subscription, connection), {
            ...deliveryRetry,
            shouldRetry: error => !(error instanceof UnacceptableContentError) && subscription.connection === connection,
          })
        }
        catch (error) {
          // A restart queues a read on the new connection.
          if (subscription.connection !== connection)
            continue
          subscription.lastError = errorMessageFromUnknown(error)
          // A queued update gets a fresh read even if the last attempt failed.
          if (subscription.updateQueued || error instanceof UnacceptableContentError)
            continue
          subscription.retryPending = true
          // The Stage can become ready while the last try waits for its earlier page. No later event retries then.
          if (stageGeneration === this.stageGeneration)
            return
        }
      }
    }
    finally {
      subscription.delivering = false
    }
  }

  /** Each try reads again, so a retry delivers the newest text and not the text of the failed try. */
  private async deliverOnce(subscription: Subscription, connection: Connection) {
    if (subscription.connection !== connection)
      return
    subscription.updateQueued = false
    subscription.retryPending = false
    const contents = await readContents(connection, subscription.uri)
    if (subscription.connection !== connection)
      return
    // The resource can change back after a lost receipt. That is a new change, because the Stage can have the lost one.
    const change = subscription.change && isEqual(contents, subscription.change.contents)
      ? subscription.change
      : { contents, revision: ++this.lastRevision, pendingRecipients: new Set(subscription.sessionIds) }
    subscription.change = change
    const { pendingRecipients } = change
    if (pendingRecipients.size > 0) {
      const { goneSessionIds } = await this.deliver({
        serverName: subscription.serverName,
        uri: subscription.uri,
        contents,
        revision: change.revision,
        sessionIds: [...pendingRecipients],
      })
      this.release(subscription, goneSessionIds.filter(id => pendingRecipients.has(id)))
      pendingRecipients.clear()
    }
    subscription.lastError = undefined
  }
}
