import type { Plugin } from 'vue'
import type { Router, RouteRecordRaw } from 'vue-router'

import Tres from '@tresjs/core'
import NProgress from 'nprogress'

import { App as CapacitorApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { Keyboard } from '@capacitor/keyboard'
import { autoAnimatePlugin } from '@formkit/auto-animate/vue'
import { errorMessageFrom } from '@moeru/std'
import { settingsSearchModules } from '@proj-airi/stage-pages/settings-search'
import { isEnvTruthy } from '@proj-airi/stage-shared'
import { bootstrapClientStorage, registerProfileReloadHandler } from '@proj-airi/stage-shared/storage'
import { trackButtonPlugin } from '@proj-airi/stage-ui/directives/track-button'
import { browserAuthorizationHandler, registerAuthorizationHandler } from '@proj-airi/stage-ui/libs/auth'
import { registerFeatureFlagClientVersionProvider } from '@proj-airi/stage-ui/libs/feature-flags'
import { setupSynced } from '@proj-airi/stage-ui/libs/pinia'
import {
  captureErrorReport,
  configureAnalyticsAdapter,
  readCachedErrorReportingEnabled,
  startErrorReporting,
} from '@proj-airi/stage-ui/libs/product-signals'
import { settingsSearch } from '@proj-airi/stage-ui/libs/settings-search'
import { useSettingsAnalytics } from '@proj-airi/stage-ui/stores/settings/analytics'
import { MotionPlugin } from '@vueuse/motion'
import { createPinia } from 'pinia'
import { setupLayouts } from 'virtual:generated-layouts'
import { createApp } from 'vue'
import { createRouter, createWebHashHistory, createWebHistory } from 'vue-router'
import { routes } from 'vue-router/auto-routes'

import App from './App.vue'

import { installDeepLinks } from './modules/deep-links'
import { i18n } from './modules/i18n'
import { WebAuthentication } from './modules/web-authentication'

import '@proj-airi/font-cjkfonts-allseto/index.css'
import '@proj-airi/font-xiaolai/index.css'
import '@unocss/reset/tailwind.css'
import 'splitpanes/dist/splitpanes.css'
import 'vue-sonner/style.css'
import './styles/main.css'
import 'uno.css'

configureAnalyticsAdapter(async (options) => {
  const { loadAnalyticsProviders } = await import('@proj-airi/stage-ui/libs/product-signals/providers')
  return loadAnalyticsProviders(options)
})

if (Capacitor.isNativePlatform()) {
  registerFeatureFlagClientVersionProvider(async () => (await CapacitorApp.getInfo()).version)

  if (Capacitor.getPlatform() === 'ios') {
    void Keyboard.setAccessoryBarVisible({ isVisible: false }).catch((error) => {
      console.warn('Failed to hide the iOS keyboard accessory bar:', errorMessageFrom(error))
    })
  }

  registerAuthorizationHandler(async ({ authorizationUrl, provider }) => {
    const url = new URL(authorizationUrl)
    if (provider)
      url.searchParams.set('provider', provider)

    return await WebAuthentication.authenticate({
      callbackScheme: 'ai.moeru.airi-pocket',
      url: url.toString(),
    })
  })
}
else {
  registerAuthorizationHandler(browserAuthorizationHandler)
}

// The settings search lists only what these modules hold. Each module decides at runtime whether it is on.
for (const [name, source] of Object.entries(settingsSearchModules))
  settingsSearch.provide(name, source)

const pinia = createPinia()

// TODO: vite-plugin-vue-layouts is long deprecated, replace with another layout solution
const routeRecords = setupLayouts(routes as RouteRecordRaw[])

let router: Router
if (isEnvTruthy(import.meta.env.VITE_APP_TARGET_HUGGINGFACE_SPACE))
  router = createRouter({ routes: routeRecords, history: createWebHashHistory() })
else
  router = createRouter({ routes: routeRecords, history: createWebHistory() })

router.beforeEach((to, from) => {
  if (to.path !== from.path)
    NProgress.start()
})

router.afterEach(() => {
  NProgress.done()
})

window.addEventListener('unhandledrejection', (event) => {
  console.warn('Unhandled rejection:', event.reason)
})

installDeepLinks(router)

async function bootstrap() {
  registerProfileReloadHandler(() => window.location.reload())

  const app = createApp(App)
  let storageReady = false
  let settleStorage!: () => void
  const storageSettled = new Promise<void>(resolve => settleStorage = resolve)
  startErrorReporting(
    app,
    () => storageReady ? useSettingsAnalytics(pinia).analyticsEnabled : readCachedErrorReportingEnabled(),
    async (options) => {
      // The native SDK reads the switch once, when it starts. Start it after the profile storage opens, so it reads
      // the saved switch. Errors before that wait in the error reporting queue.
      await storageSettled
      const { createSentryAdapter } = await import('./modules/sentry')
      return createSentryAdapter(options)
    },
  )

  let profile: Awaited<ReturnType<typeof bootstrapClientStorage>>['profile']
  try {
    ({ profile } = await bootstrapClientStorage())
    storageReady = true
  }
  catch (error) {
    captureErrorReport(error, { phase: 'storage-bootstrap', surface: 'mobile' })
    throw error
  }
  finally {
    settleStorage()
  }

  const synced = setupSynced({ profileId: profile.id })
  pinia.use(synced.pinia)

  app
    .use(synced.vue)
    .use(MotionPlugin)
    // TODO: Fix autoAnimatePlugin type error
    .use(autoAnimatePlugin as unknown as Plugin)
    .use(router)
    .use(pinia)
    .use(i18n)
    .use(Tres)
    .use(trackButtonPlugin)
    .mount('#app')
}

void bootstrap()

if (import.meta.env.DEV && !import.meta.env.SSR) {
  function captureEvents(el: HTMLElement) {
    // Force `pointer-events: auto` as DismissableLayer in Reka UI adds
    // `pointer-events: none` to document body.
    el.style.pointerEvents = 'auto'

    // We need to capture events inside elements like devtools to prevent them
    // from leaking to other layers (like DismissableLayer in Reka UI).
    //
    // See: https://github.com/unovue/reka-ui/blob/14866201d179b8bae3c8b4346a1ca8eff1c5eaa4/packages/radix-vue/src/DismissableLayer/DismissableLayer.vue#L186-L188
    el.addEventListener('focus', e => e.stopPropagation(), { capture: true })
    el.addEventListener('blur', e => e.stopPropagation(), { capture: true })
    el.addEventListener('pointerdown', e => e.stopPropagation(), { capture: true })
  }

  const observer = new MutationObserver((mutationsList, observer) => {
    for (const mutation of mutationsList) {
      if (mutation.type === 'childList') {
        const devtoolsContainer = document.getElementById('__vue-devtools-container__')

        if (devtoolsContainer) {
          captureEvents(devtoolsContainer)
          observer.disconnect()
        }
      }
    }
  })

  observer.observe(document.body, { childList: true, subtree: true })

  // Disconnect on timeout in case the MutationObserver is left here forever.
  // `observer.disconnect()` is idempotent, so it's safe to call it multiple times.
  setTimeout(() => observer.disconnect(), 15 * 1000)
}
