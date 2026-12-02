import type { ProcessShutdownSignal } from './libs/process-shutdown'

import process from 'node:process'

import { useLogger } from '@guiiai/logg'
import { serve } from '@hono/node-server'

import { createApp } from './app'
import { claimProcessShutdown, shutdownTelemetry } from './libs/process-shutdown'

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

  let shutdownSignal: ProcessShutdownSignal | null = null
  const releaseShutdown = claimProcessShutdown((signal) => {
    shutdownSignal = signal
    logger.withFields({ signal }).log('Shutting down API server')
    server.close()
  })

  process.on('uncaughtException', error => handleProcessError(error, 'Uncaught exception'))
  process.on('unhandledRejection', error => handleProcessError(error, 'Unhandled rejection'))

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('close', () => resolve())
      server.once('error', error => reject(error))
    })
  }
  finally {
    releaseShutdown()
    // Stop injeca units (stream consumers, Redis, DB) before flushing OpenTelemetry.
    await stop()
    await shutdownTelemetry()
  }

  if (shutdownSignal)
    process.exit(0)
}
