import type { ExplainRequest, MemorySource, RecallRequest } from './contracts'

import { defineInvoke } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/websocket/native'
import { array, parse } from 'valibot'

import { authenticate, explain, explainSchema, recall, recallResultSchema, statusSchema, synchronize } from './contracts'

/**
 * One browser or Electron window's authenticated connection to a local Subnext host.
 * Operations wait for authentication. A close or dispose cancels pending Eventa invokes and never reconnects implicitly.
 */
export class SubnextClient {
  private readonly socket: WebSocket
  private readonly context: ReturnType<typeof createContext>['context']
  private readonly connected: Promise<void>

  constructor(options: { url: string, token: string, profileId: string }) {
    const url = new URL(options.url)
    if (url.protocol !== 'wss:' && (url.protocol !== 'ws:' || !['localhost', '127.0.0.1'].includes(url.hostname)))
      throw new Error('Use ws://127.0.0.1, ws://localhost, or a wss:// WebSocket URL.')
    if (url.username || url.password || url.search || url.hash)
      throw new Error('The memory service URL cannot contain credentials, a query, or a fragment.')
    this.socket = new WebSocket(url)
    this.context = createContext(this.socket).context
    this.connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.socket.close()
        reject(new Error('Memory service connection timed out.'))
      }, 10_000)
      this.socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      this.socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Memory service connection failed.'))
      }, { once: true })
      this.socket.addEventListener('close', () => {
        clearTimeout(timer)
        reject(new Error('Memory service connection closed.'))
      }, { once: true })
    }).then(async () => {
      try {
        await defineInvoke(this.context, authenticate)({ token: options.token, profileId: options.profileId }, { signal: AbortSignal.timeout(10_000) })
      }
      catch {
        throw new Error('Memory service authentication failed.')
      }
    })
    // A caller can dispose before making its first request. Keep that rejection owned by this connection.
    void this.connected.catch(() => {})
  }

  async synchronize(sources: MemorySource[]) {
    await this.connected
    return parse(array(statusSchema), await defineInvoke(this.context, synchronize)({ sources }, { signal: AbortSignal.timeout(60_000) }))
  }

  async ready() {
    await this.connected
  }

  async recall(input: RecallRequest) {
    await this.connected
    return parse(recallResultSchema, await defineInvoke(this.context, recall)(input, { signal: AbortSignal.timeout(60_000) }))
  }

  async explain(input: ExplainRequest) {
    const validated = parse(explainSchema, input)
    await this.connected
    return defineInvoke(this.context, explain)(validated, { signal: AbortSignal.timeout(60_000) })
  }

  dispose() {
    this.context.abort(new Error('Memory service connection disposed.'))
    this.socket.close()
  }
}
