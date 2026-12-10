import type { PWAUpdateStatus } from '@proj-airi/stage-ui/components'

import type { ServiceWorkerLike, ServiceWorkerRegistrationLike } from './pwa-lifecycle'

import { describe, expect, it, vi } from 'vitest'

import { createPWAUpdateLifecycle } from './pwa-lifecycle'

function createMockWorker(initialState: ServiceWorkerState = 'installing') {
  let state = initialState
  const listeners = new Set<() => void>()

  const worker: ServiceWorkerLike = {
    get state() {
      return state
    },
    addEventListener(_type, listener) {
      listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    },
  }

  return {
    worker,
    setState(next: ServiceWorkerState) {
      state = next
      for (const listener of listeners) {
        listener()
      }
    },
  }
}

function createMockRegistration(init?: {
  active?: ServiceWorkerLike | null
  waiting?: ServiceWorkerLike | null
  installing?: ServiceWorkerLike | null
}) {
  let active = init?.active ?? null
  let waiting = init?.waiting ?? null
  let installing = init?.installing ?? null
  const listeners = new Set<() => void>()

  const registration: ServiceWorkerRegistrationLike = {
    get active() {
      return active
    },
    get waiting() {
      return waiting
    },
    get installing() {
      return installing
    },
    addEventListener(_type, listener) {
      listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    },
  }

  return {
    registration,
    triggerUpdateFound(nextInstalling: ServiceWorkerLike) {
      installing = nextInstalling
      for (const listener of listeners) {
        listener()
      }
    },
    setActive(worker: ServiceWorkerLike | null) {
      active = worker
    },
    setWaiting(worker: ServiceWorkerLike | null) {
      waiting = worker
    },
  }
}

describe('createPWAUpdateLifecycle', () => {
  it('ignores initial install when no active service worker exists', () => {
    const statuses: PWAUpdateStatus[] = []
    const onShowPrompt = vi.fn()
    const onHidePrompt = vi.fn()

    const lifecycle = createPWAUpdateLifecycle({
      remindAfterMs: 60_000,
      hasController: () => false,
      onStatusChange: status => statuses.push(status),
      onShowPrompt,
      onHidePrompt,
    })

    const mockReg = createMockRegistration({ active: null })
    const installing = createMockWorker('installing')

    lifecycle.attachRegistration(mockReg.registration)
    mockReg.triggerUpdateFound(installing.worker)
    installing.setState('installed')

    expect(lifecycle.status()).toBe('idle')
    expect(statuses).toEqual([])
    expect(onShowPrompt).not.toHaveBeenCalled()
  })

  it('transitions from downloading to ready when an update installs', () => {
    const statuses: PWAUpdateStatus[] = []
    const onShowPrompt = vi.fn()
    const onHidePrompt = vi.fn()

    const lifecycle = createPWAUpdateLifecycle({
      remindAfterMs: 60_000,
      hasController: () => true,
      onStatusChange: status => statuses.push(status),
      onShowPrompt,
      onHidePrompt,
    })

    const active = createMockWorker('activated')
    const mockReg = createMockRegistration({ active: active.worker })
    const installing = createMockWorker('installing')

    lifecycle.attachRegistration(mockReg.registration)
    mockReg.triggerUpdateFound(installing.worker)

    expect(lifecycle.status()).toBe('downloading')
    expect(onShowPrompt).toHaveBeenLastCalledWith('downloading')

    installing.setState('installed')

    expect(lifecycle.status()).toBe('ready')
    expect(onShowPrompt).toHaveBeenLastCalledWith('ready')
    expect(statuses).toEqual(['downloading', 'ready'])
  })

  it('surfaces ready prompt even if user dismissed the downloading banner', () => {
    const onShowPrompt = vi.fn()
    const onHidePrompt = vi.fn()

    const lifecycle = createPWAUpdateLifecycle({
      remindAfterMs: 60_000,
      hasController: () => true,
      onStatusChange: () => {},
      onShowPrompt,
      onHidePrompt,
    })

    const active = createMockWorker('activated')
    const mockReg = createMockRegistration({ active: active.worker })
    const installing = createMockWorker('installing')

    lifecycle.attachRegistration(mockReg.registration)
    mockReg.triggerUpdateFound(installing.worker)

    lifecycle.dismiss()
    expect(onHidePrompt).toHaveBeenCalledTimes(1)

    installing.setState('installed')
    expect(lifecycle.status()).toBe('ready')
    expect(onShowPrompt).toHaveBeenLastCalledWith('ready')
  })

  it('transitions to error when installing worker becomes redundant', () => {
    const onShowPrompt = vi.fn()
    const lifecycle = createPWAUpdateLifecycle({
      remindAfterMs: 60_000,
      hasController: () => true,
      onStatusChange: () => {},
      onShowPrompt,
      onHidePrompt: () => {},
    })

    const active = createMockWorker('activated')
    const mockReg = createMockRegistration({ active: active.worker })
    const installing = createMockWorker('installing')

    lifecycle.attachRegistration(mockReg.registration)
    mockReg.triggerUpdateFound(installing.worker)
    installing.setState('redundant')

    expect(lifecycle.status()).toBe('error')
    expect(lifecycle.errorSource()).toBe('install')
    expect(onShowPrompt).toHaveBeenLastCalledWith('error')

    lifecycle.markError('activate')
    expect(lifecycle.errorSource()).toBe('activate')

    lifecycle.resetForRetry()
    expect(lifecycle.errorSource()).toBeNull()
  })

  it('respects remindAfterMs after dismissing ready prompt and resets on retry', () => {
    let currentTime = 1_000
    const onShowPrompt = vi.fn()
    const onHidePrompt = vi.fn()

    const lifecycle = createPWAUpdateLifecycle({
      remindAfterMs: 10_000,
      now: () => currentTime,
      hasController: () => true,
      onStatusChange: () => {},
      onShowPrompt,
      onHidePrompt,
    })

    lifecycle.markReady()
    expect(onShowPrompt).toHaveBeenCalledTimes(1)

    lifecycle.dismiss()
    expect(onHidePrompt).toHaveBeenCalledTimes(1)

    currentTime = 5_000
    lifecycle.recheckPromptVisibility()
    expect(onShowPrompt).toHaveBeenCalledTimes(1)

    currentTime = 11_001
    lifecycle.recheckPromptVisibility()
    expect(onShowPrompt).toHaveBeenCalledTimes(2)

    lifecycle.markUpdating()
    expect(lifecycle.status()).toBe('updating')
    expect(onShowPrompt).toHaveBeenLastCalledWith('updating')

    lifecycle.resetForRetry()
    expect(lifecycle.status()).toBe('idle')
  })
})
