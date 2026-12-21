import type { AddressInfo } from 'node:net'

import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/websocket/native'
import { parse } from 'valibot'
import { WebSocketServer } from 'ws'

import { authenticate, authenticateSchema, explain, explainSchema, recall, recallSchema, synchronize, synchronizeSchema } from './contracts'
import { SubnextRuntime } from './native'

/**
 * Hosts the same Eventa protocol for web and Electron renderers on loopback.
 * A socket authenticates once and remains bound to that profile. Close disposes all sockets and native commands.
 */
export class SubnextServer {
  private readonly server: WebSocketServer
  private readonly runtime: SubnextRuntime

  constructor(options: { executable: string, dataDirectory: string, token: string, origins: string[], port: number }) {
    if (options.token.length < 32 || !options.origins.length)
      throw new Error('Subnext needs a service token and an explicit browser origin allowlist.')
    this.runtime = new SubnextRuntime({ executable: options.executable, dataDirectory: options.dataDirectory })
    const expected = Buffer.from(options.token)
    this.server = new WebSocketServer({
      host: '127.0.0.1',
      port: options.port,
      maxPayload: 16 * 1024 * 1024,
      perMessageDeflate: false,
      verifyClient: ({ origin }, accept) => accept(!origin || options.origins.includes(origin), 403),
    })
    this.server.on('connection', (socket) => {
      // NOTICE:
      // The Eventa native adapter accepts ws's browser-compatible properties at runtime.
      // Its declaration requires the DOM WebSocket, whose event types differ from @types/ws.
      // Source: @moeru/eventa/dist/adapters/websocket/native/index.mjs.
      // Remove the cast when Eventa exposes a shared native/server WebSocket transport type.
      const { context } = createContext(socket as unknown as globalThis.WebSocket)
      let profile: string | undefined
      const timeout = setTimeout(() => socket.close(1008, 'Authentication required'), 10_000)
      const authenticated = () => {
        if (!profile)
          throw new Error('Authenticate before using memory.')
        return profile
      }
      defineInvokeHandler(context, authenticate, (raw) => {
        if (profile)
          throw new Error('This connection is already bound to a profile.')
        const input = parse(authenticateSchema, raw)
        const received = Buffer.from(input.token)
        if (received.length !== expected.length || !timingSafeEqual(received, expected))
          throw new Error('Memory service authentication failed.')
        profile = input.profileId
        clearTimeout(timeout)
        return { version: 1 as const }
      })
      defineInvokeHandler(context, synchronize, (raw) => {
        const owner = authenticated()
        const { sources } = parse(synchronizeSchema, raw)
        if (new Set(sources.map(source => source.id)).size !== sources.length)
          throw new Error('Memory source ids must be distinct.')
        return this.runtime.synchronize(owner, sources)
      })
      defineInvokeHandler(context, recall, raw => this.runtime.recall(authenticated(), parse(recallSchema, raw)))
      defineInvokeHandler(context, explain, (raw) => {
        const owner = authenticated()
        const input = parse(explainSchema, raw)
        return this.runtime.explain(owner, input.persona, input.scope, input.nodeId)
      })
      socket.once('close', () => clearTimeout(timeout))
    })
  }

  async ready() {
    if (!this.server.address()) {
      await new Promise<void>((resolve, reject) => {
        this.server.once('listening', resolve)
        this.server.once('error', reject)
      })
    }
    return (this.server.address() as AddressInfo).port
  }

  async close() {
    this.runtime.dispose()
    for (const socket of this.server.clients)
      socket.terminate()
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()))
  }
}
