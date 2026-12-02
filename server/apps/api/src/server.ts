import process from 'node:process'

import { useLogger } from '@guiiai/logg'
import { serve } from '@hono/node-server'

import { createApp } from './app'

function handleProcessError(error: unknown, type: string) {
  useLogger().withError(error).error(type)
}

/**
 * Starts the dedicated resource API HTTP/WebSocket process and owns its shutdown lifecycle.
 *
 * Call stack:
 *
 * runApiServer
 *   -> {@link createApp}
 *     -> buildApp
 *       -> business HTTP, WebSocket routes, and Redis Stream consumers
 */
export async function runApiServer(): Promise<void> {
  const logger = useLogger('api-server').useGlobalConfig()
  const { app, injectWebSocket, port, hostname, stop } = await createApp()
  const server = serve({ fetch: app.fetch, port, hostname })
  injectWebSocket(server)

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown)
      return
    shuttingDown = true
    logger.withFields({ signal }).log('Shutting down API server')
    server.close()
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('uncaughtException', error => handleProcessError(error, 'Uncaught exception'))
  process.on('unhandledRejection', error => handleProcessError(error, 'Unhandled rejection'))

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('close', () => resolve())
      server.once('error', error => reject(error))
    })
  }
  finally {
    // Stop injeca units (stream consumers, Redis, DB) after the HTTP listener closes.
    await stop()
  }
}
