import type { PWAUpdateStatus } from '@proj-airi/stage-ui/components'

import { isEnvTruthy } from '@proj-airi/stage-shared'
import { ToasterPWAUpdateReady } from '@proj-airi/stage-ui/components'
import { breakpointsTailwind, useBreakpoints, useEventListener } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, defineComponent, h, markRaw, onMounted, onScopeDispose, ref, watch } from 'vue'
import { toast } from 'vue-sonner'

import { createPWAUpdateLifecycle } from './pwa-lifecycle'

// AIRI is often left open for days. Without a periodic check the browser only looks for a
// new service worker on navigation, so a long-lived tab never learns about a deploy.
const UPDATE_CHECK_INTERVAL_MS = Number(import.meta.env.VITE_PWA_UPDATE_CHECK_INTERVAL_MS) || 60 * 60 * 1000
// "Later" hides the ready prompt; it comes back on a later check after this long.
const REMIND_AFTER_MS = 6 * 60 * 60 * 1000
const TOAST_ID = 'pwa-update-ready'

export const usePWAStore = defineStore('pwa', () => {
  const updateReadyHooks = ref<(() => void)[]>([])
  const status = ref<PWAUpdateStatus>('idle')
  const progress = ref<number | undefined>(undefined)
  const lastCheckedAt = ref<string>()
  const needRefresh = computed(() => status.value === 'ready' || status.value === 'updating')
  const isPromptVisible = ref(false)
  const breakpoints = useBreakpoints(breakpointsTailwind)
  const isMobile = breakpoints.smaller('md')

  // Assigned by registerSW once mounted; the prompt only triggers it after registration.
  let updateSW: (reloadPage?: boolean) => Promise<void> = async () => {}
  let registration: ServiceWorkerRegistration | undefined
  let checkIntervalId: ReturnType<typeof setInterval> | undefined

  function hidePrompt() {
    isPromptVisible.value = false
    toast.dismiss(TOAST_ID)
  }

  let acceptUpdate = () => {}
  let dismissPrompt = () => {}
  let retryUpdate = () => {}

  const ToastContent = markRaw(defineComponent({
    name: 'PWAUpdateToastContent',
    setup() {
      return () => h(ToasterPWAUpdateReady, {
        id: TOAST_ID,
        status: status.value === 'idle' ? 'ready' : status.value,
        progress: progress.value,
        layout: isMobile.value ? 'mobile' : 'desktop',
        onUpdate: () => acceptUpdate(),
        onDismiss: () => dismissPrompt(),
        onRetry: () => retryUpdate(),
      })
    },
  }))

  function showPrompt() {
    isPromptVisible.value = true
    toast.custom(ToastContent, {
      id: TOAST_ID,
      // Stay until the user answers: a toast that times out is an update nobody saw.
      duration: Number.POSITIVE_INFINITY,
      position: isMobile.value ? 'top-center' : 'bottom-right',
    })
  }

  const lifecycle = createPWAUpdateLifecycle({
    remindAfterMs: REMIND_AFTER_MS,
    onStatusChange: (nextStatus) => {
      status.value = nextStatus
      if (nextStatus !== 'downloading') {
        progress.value = undefined
      }
    },
    onShowPrompt: (nextStatus) => {
      console.info('[pwa] prompt shown', { status: nextStatus })
      showPrompt()
    },
    onHidePrompt: () => {
      hidePrompt()
    },
  })

  async function checkForUpdate(reason: string) {
    if (!registration || registration.installing || !navigator.onLine) {
      return
    }
    lastCheckedAt.value = new Date().toISOString()
    console.info('[pwa] checking for a new service worker', { reason })
    try {
      await registration.update()
    }
    catch (err) {
      console.warn('[pwa] update check failed', err)
    }
    lifecycle.recheckPromptVisibility()
  }

  acceptUpdate = () => {
    console.info('[pwa] user accepted; activating the waiting service worker and reloading')
    lifecycle.markUpdating()
    void updateSW(true).catch((err) => {
      console.warn('[pwa] failed to activate waiting service worker', err)
      lifecycle.markError('activate')
    })
  }

  dismissPrompt = () => {
    console.info('[pwa] prompt dismissed', { status: status.value, remindAfterMs: REMIND_AFTER_MS })
    lifecycle.dismiss()
  }

  retryUpdate = () => {
    if (lifecycle.errorSource() === 'activate') {
      console.info('[pwa] retrying waiting service worker activation')
      acceptUpdate()
      return
    }
    console.info('[pwa] retrying update check')
    lifecycle.resetForRetry()
    void checkForUpdate('retry')
  }

  watch(isMobile, () => {
    if (isPromptVisible.value) {
      showPrompt()
    }
  })

  onScopeDispose(() => {
    lifecycle.dispose()
    if (checkIntervalId) {
      clearInterval(checkIntervalId)
      checkIntervalId = undefined
    }
  })

  onMounted(async () => {
    if (import.meta.env.SSR) {
      return
    }
    if (isEnvTruthy(import.meta.env.VITE_APP_TARGET_HUGGINGFACE_SPACE)) {
      return
    }

    const { registerSW } = await import('../modules/pwa')

    updateSW = registerSW({
      onRegisteredSW(swUrl, r) {
        registration = r
        console.info('[pwa] service worker registered', { swUrl, active: !!r?.active, waiting: !!r?.waiting, installing: !!r?.installing, intervalMs: UPDATE_CHECK_INTERVAL_MS })
        if (r) {
          lifecycle.attachRegistration(r)
        }
        checkIntervalId = setInterval(() => void checkForUpdate('interval'), UPDATE_CHECK_INTERVAL_MS)
      },
      onRegisterError(err) {
        console.warn('[pwa] service worker registration failed', err)
      },
      onNeedRefresh: () => {
        console.info('[pwa] new service worker installed and waiting')
        lifecycle.markReady()
      },
    })

    // Coming back to the tab is the cheapest moment to look again.
    useEventListener(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdate('visible')
      }
    })
    useEventListener(window, 'online', () => void checkForUpdate('online'))

    updateReadyHooks.value.push(updateSW)
  })

  return {
    status,
    progress,
    needRefresh,
    lastCheckedAt,
    checkForUpdate,
    acceptUpdate: () => acceptUpdate(),
    dismissPrompt: () => dismissPrompt(),
    retryUpdate: () => retryUpdate(),
  }
})
