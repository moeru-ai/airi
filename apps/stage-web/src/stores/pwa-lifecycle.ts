import type { PWAUpdateStatus } from '@proj-airi/stage-ui/components'

export interface ServiceWorkerLike {
  readonly state: ServiceWorkerState
  addEventListener: (type: 'statechange', listener: () => void) => void
  removeEventListener?: (type: 'statechange', listener: () => void) => void
}

export interface ServiceWorkerRegistrationLike {
  readonly active: ServiceWorkerLike | null
  readonly waiting: ServiceWorkerLike | null
  readonly installing: ServiceWorkerLike | null
  addEventListener: (type: 'updatefound', listener: () => void) => void
  removeEventListener?: (type: 'updatefound', listener: () => void) => void
}

export interface PWAUpdateLifecycleOptions {
  remindAfterMs: number
  now?: () => number
  hasController?: () => boolean
  onStatusChange: (status: PWAUpdateStatus) => void
  onShowPrompt: (status: Exclude<PWAUpdateStatus, 'idle'>) => void
  onHidePrompt: () => void
}

export type PWAUpdateErrorSource = 'install' | 'activate'

export interface PWAUpdateLifecycleController {
  readonly status: () => PWAUpdateStatus
  readonly errorSource: () => PWAUpdateErrorSource | null
  attachRegistration: (registration: ServiceWorkerRegistrationLike) => void
  markReady: () => void
  markUpdating: () => void
  markError: (source?: PWAUpdateErrorSource) => void
  dismiss: () => void
  resetForRetry: () => void
  recheckPromptVisibility: () => void
  dispose: () => void
}

export function createPWAUpdateLifecycle(options: PWAUpdateLifecycleOptions): PWAUpdateLifecycleController {
  const now = options.now ?? (() => Date.now())
  const hasController = options.hasController ?? (() => typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller))

  let currentStatus: PWAUpdateStatus = 'idle'
  let currentErrorSource: PWAUpdateErrorSource | null = null
  let readyDismissedAt = 0
  let downloadingDismissed = false
  const cleanups: (() => void)[] = []
  let trackedInstalling: ServiceWorkerLike | null = null

  function setStatus(next: PWAUpdateStatus) {
    if (currentStatus === next) {
      return
    }
    currentStatus = next
    options.onStatusChange(next)
  }

  function showIfAllowed(status: Exclude<PWAUpdateStatus, 'idle'>) {
    if (status === 'downloading' && downloadingDismissed) {
      return
    }
    if (status === 'ready' && readyDismissedAt > 0 && now() - readyDismissedAt < options.remindAfterMs) {
      return
    }
    options.onShowPrompt(status)
  }

  function trackInstallingWorker(worker: ServiceWorkerLike, hasActiveWorker: boolean) {
    if (trackedInstalling === worker) {
      return
    }
    trackedInstalling = worker

    // Only surface download progress when an active worker already controls the app.
    // The initial install is an offline cache warm-up, not an update.
    if (!hasActiveWorker && !hasController()) {
      return
    }

    downloadingDismissed = false
    setStatus('downloading')
    showIfAllowed('downloading')

    const handleStateChange = () => {
      if (worker.state === 'installed') {
        if (hasActiveWorker || hasController()) {
          setStatus('ready')
          showIfAllowed('ready')
        }
      }
      else if (worker.state === 'redundant' && currentStatus === 'downloading') {
        currentErrorSource = 'install'
        setStatus('error')
        showIfAllowed('error')
      }
    }

    worker.addEventListener('statechange', handleStateChange)
    cleanups.push(() => worker.removeEventListener?.('statechange', handleStateChange))
  }

  function attachRegistration(registration: ServiceWorkerRegistrationLike) {
    if (registration.waiting) {
      setStatus('ready')
      showIfAllowed('ready')
    }
    else if (registration.installing) {
      trackInstallingWorker(registration.installing, Boolean(registration.active))
    }

    const handleUpdateFound = () => {
      if (!registration.installing) {
        return
      }
      trackInstallingWorker(registration.installing, Boolean(registration.active))
    }

    registration.addEventListener('updatefound', handleUpdateFound)
    cleanups.push(() => registration.removeEventListener?.('updatefound', handleUpdateFound))
  }

  function markReady() {
    currentErrorSource = null
    setStatus('ready')
    showIfAllowed('ready')
  }

  function markUpdating() {
    currentErrorSource = null
    setStatus('updating')
    options.onShowPrompt('updating')
  }

  function markError(source: PWAUpdateErrorSource = 'install') {
    currentErrorSource = source
    setStatus('error')
    showIfAllowed('error')
  }

  function dismiss() {
    if (currentStatus === 'downloading') {
      downloadingDismissed = true
      options.onHidePrompt()
      return
    }
    if (currentStatus === 'ready') {
      readyDismissedAt = now()
      options.onHidePrompt()
      return
    }
    if (currentStatus === 'error') {
      currentErrorSource = null
      setStatus('idle')
      options.onHidePrompt()
    }
  }

  function resetForRetry() {
    currentErrorSource = null
    readyDismissedAt = 0
    downloadingDismissed = false
    trackedInstalling = null
    setStatus('idle')
    options.onHidePrompt()
  }

  function recheckPromptVisibility() {
    if (currentStatus === 'ready') {
      showIfAllowed('ready')
    }
  }

  function dispose() {
    for (const cleanup of cleanups) {
      cleanup()
    }
    cleanups.length = 0
    trackedInstalling = null
  }

  return {
    status: () => currentStatus,
    errorSource: () => currentErrorSource,
    attachRegistration,
    markReady,
    markUpdating,
    markError,
    dismiss,
    resetForRetry,
    recheckPromptVisibility,
    dispose,
  }
}
