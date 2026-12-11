import process from 'node:process'

export type ProcessShutdownSignal = 'SIGINT' | 'SIGTERM'
export type ShutdownHook = () => Promise<void> | void

export interface SignalTarget {
  on: (signal: ProcessShutdownSignal, listener: (signal: ProcessShutdownSignal) => void) => unknown
  off: (signal: ProcessShutdownSignal, listener: (signal: ProcessShutdownSignal) => void) => unknown
  exit: (code?: number) => unknown
}

export interface ProcessShutdownCoordinator {
  registerTelemetryShutdown: (hook: ShutdownHook) => void
  claimProcessShutdown: (onSignal: (signal: ProcessShutdownSignal) => void) => () => void
  shutdownTelemetry: () => Promise<void>
}

/**
 * Coordinates process signal ownership between the OpenTelemetry preload and the application server.
 *
 * State transitions:
 * - Before `claimProcessShutdown()`, registering telemetry installs a fallback SIGTERM/SIGINT handler
 *   that flushes telemetry and exits if termination happens during startup retries.
 * - Calling `claimProcessShutdown()` removes the preload fallback so the server owns the single
 *   shutdown sequence: drain HTTP -> stop injeca (consumers, Redis, DB) -> flush telemetry -> exit.
 */
export function createProcessShutdownCoordinator(
  target: SignalTarget = process,
): ProcessShutdownCoordinator {
  let telemetryHook: ShutdownHook | null = null
  let claimed = false
  let fallbackListener: ((signal: ProcessShutdownSignal) => void) | null = null

  function detachFallback(): void {
    if (!fallbackListener)
      return
    target.off('SIGTERM', fallbackListener)
    target.off('SIGINT', fallbackListener)
    fallbackListener = null
  }

  async function shutdownTelemetry(): Promise<void> {
    const hook = telemetryHook
    telemetryHook = null
    if (hook)
      await hook()
  }

  return {
    registerTelemetryShutdown(hook) {
      telemetryHook = hook
      if (claimed || fallbackListener)
        return

      let shuttingDown = false
      fallbackListener = () => {
        if (shuttingDown)
          return
        shuttingDown = true
        detachFallback()
        void shutdownTelemetry().finally(() => {
          target.exit(0)
        })
      }
      target.on('SIGTERM', fallbackListener)
      target.on('SIGINT', fallbackListener)
    },

    claimProcessShutdown(onSignal) {
      claimed = true
      detachFallback()

      let signaled = false
      const listener = (signal: ProcessShutdownSignal) => {
        if (signaled)
          return
        signaled = true
        onSignal(signal)
      }
      target.on('SIGTERM', listener)
      target.on('SIGINT', listener)

      return () => {
        target.off('SIGTERM', listener)
        target.off('SIGINT', listener)
      }
    },

    shutdownTelemetry,
  }
}

const defaultCoordinator = createProcessShutdownCoordinator()

export const registerTelemetryShutdown = defaultCoordinator.registerTelemetryShutdown
export const claimProcessShutdown = defaultCoordinator.claimProcessShutdown
export const shutdownTelemetry = defaultCoordinator.shutdownTelemetry
