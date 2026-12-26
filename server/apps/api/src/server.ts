import type { ProcessShutdownSignal } from './libs/process-shutdown'

import process from 'node:process'

import { useLogger } from '@guiiai/logg'
import { serve } from '@hono/node-server'

import { createApp } from './app'
import { claimProcessShutdown, shutdownTelemetry } from './libs/process-shutdown'

/** Caps HTTP/WS drain wait so stream consumers and telemetry always finish before platform SIGKILL. */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5000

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
  const { app, injectWebSocket, closeWebSockets, drainVoiceUsage, port, hostname, stop } = await createApp()
  const server = serve({ fetch: app.fetch, port, hostname })
  injectWebSocket(server)

  let shutdownSignal: ProcessShutdownSignal | null = null
  let drainTimer: ReturnType<typeof setTimeout> | null = null
  const releaseShutdown = claimProcessShutdown((signal) => {
    shutdownSignal = signal
    logger.withFields({ signal }).log('Shutting down API server')
    closeWebSockets()
    server.close()
    if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function')
      server.closeIdleConnections()
    drainTimer = setTimeout(() => {
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function')
        server.closeAllConnections()
    }, SHUTDOWN_DRAIN_TIMEOUT_MS)
    drainTimer.unref()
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
    if (drainTimer)
      clearTimeout(drainTimer)
    releaseShutdown()
    // Voice cost lookups read Redis, so they finish before injeca stops it.
    await drainVoiceUsage()
    // Stop injeca units (stream consumers, Redis, DB) before flushing OpenTelemetry.
    await stop()
    await shutdownTelemetry()
  }

  if (shutdownSignal)
    process.exit(0)
}
