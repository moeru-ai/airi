import type { ProcessShutdownSignal, SignalTarget } from '../process-shutdown'

import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { createProcessShutdownCoordinator } from '../process-shutdown'

function createFakeSignalTarget() {
  const emitter = new EventEmitter()
  const exit = vi.fn()
  const target: SignalTarget = {
    on: (signal, listener) => emitter.on(signal, listener),
    off: (signal, listener) => emitter.off(signal, listener),
    exit,
  }
  return {
    target,
    exit,
    emit: (signal: ProcessShutdownSignal) => emitter.emit(signal, signal),
    listenerCount: (signal: ProcessShutdownSignal) => emitter.listenerCount(signal),
  }
}

describe('createProcessShutdownCoordinator', () => {
  it('flushes telemetry and exits via fallback when SIGTERM arrives before the server claims shutdown', async () => {
    const fake = createFakeSignalTarget()
    const coordinator = createProcessShutdownCoordinator(fake.target)
    const telemetryShutdown = vi.fn(async () => {})

    coordinator.registerTelemetryShutdown(telemetryShutdown)
    fake.emit('SIGTERM')

    await vi.waitFor(() => expect(fake.exit).toHaveBeenCalledWith(0))
    expect(telemetryShutdown).toHaveBeenCalledTimes(1)
  })

  it('hands off signal ownership to the server and flushes telemetry only after app cleanup', async () => {
    const fake = createFakeSignalTarget()
    const coordinator = createProcessShutdownCoordinator(fake.target)
    const steps: string[] = []

    coordinator.registerTelemetryShutdown(async () => {
      steps.push('telemetry-shutdown')
    })

    const release = coordinator.claimProcessShutdown(() => {
      steps.push('http-close')
    })

    expect(fake.listenerCount('SIGTERM')).toBe(1)
    expect(fake.listenerCount('SIGINT')).toBe(1)

    // Duplicate signals only trigger shutdown once and never invoke preload exit directly.
    fake.emit('SIGTERM')
    fake.emit('SIGTERM')
    expect(fake.exit).not.toHaveBeenCalled()

    steps.push('app-stop')
    await coordinator.shutdownTelemetry()
    await coordinator.shutdownTelemetry()
    release()

    expect(steps).toEqual(['http-close', 'app-stop', 'telemetry-shutdown'])
    expect(fake.listenerCount('SIGTERM')).toBe(0)
    expect(fake.listenerCount('SIGINT')).toBe(0)
  })
})
