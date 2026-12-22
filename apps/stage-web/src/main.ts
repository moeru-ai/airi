import type { Plugin } from 'vue'
import type { Router, RouteRecordRaw } from 'vue-router'

import Tres from '@tresjs/core'
import NProgress from 'nprogress'

import { autoAnimatePlugin } from '@formkit/auto-animate/vue'
import { PiniaColada } from '@pinia/colada'
import { settingsSearchModules } from '@proj-airi/stage-pages/settings-search'
import { isEnvTruthy } from '@proj-airi/stage-shared'
import { bootstrapClientStorage, registerProfileReloadHandler } from '@proj-airi/stage-shared/storage'
import { pushToTalkTriggerKey } from '@proj-airi/stage-ui/composables/push-to-talk-trigger'
import { trackButtonPlugin } from '@proj-airi/stage-ui/directives/track-button'
import { browserAuthorizationHandler, registerAuthorizationHandler, registerAuthSessionBackend } from '@proj-airi/stage-ui/libs/auth'
import { piniaPluginTracing, setupSynced } from '@proj-airi/stage-ui/libs/pinia'
import {
  captureErrorReport,
  configureAnalyticsAdapter,
  readCachedErrorReportingEnabled,
  startErrorReporting,
} from '@proj-airi/stage-ui/libs/product-signals'
import { IS_WEB_BFF_AUTH } from '@proj-airi/stage-ui/libs/server'
import { settingsSearch } from '@proj-airi/stage-ui/libs/settings-search'
import { useSettingsAnalytics } from '@proj-airi/stage-ui/stores/settings/analytics'
import { useMediaQuery } from '@vueuse/core'
import { MotionPlugin } from '@vueuse/motion'
import { createPinia } from 'pinia'
import { setupLayouts } from 'virtual:generated-layouts'
import { createApp } from 'vue'
import { createRouter, createWebHashHistory, createWebHistory } from 'vue-router'
import { routes } from 'vue-router/auto-routes'

import App from './App.vue'

import { createWebBffAuthBackend } from './libs/web-bff-auth-backend'
import { i18n } from './modules/i18n'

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
const useWebBffAuth = IS_WEB_BFF_AUTH && !isEnvTruthy(import.meta.env.VITE_APP_TARGET_HUGGINGFACE_SPACE)
if (useWebBffAuth)
  registerAuthSessionBackend(createWebBffAuthBackend())
else
  registerAuthorizationHandler(browserAuthorizationHandler)

// The settings search lists only what these modules hold. Each module decides at runtime whether it is on.
for (const [name, source] of Object.entries({
  ...settingsSearchModules,
  'settings:characters': { routes: ['/settings/characters'] },
}))
  settingsSearch.provide(name, source)

const pinia = createPinia()
if (import.meta.env.DEV)
  pinia.use(piniaPluginTracing)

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

async function bootstrap() {
  registerProfileReloadHandler(() => window.location.reload())

  const app = createApp(App)
  let storageReady = false
  startErrorReporting(
    app,
    () => storageReady ? useSettingsAnalytics(pinia).analyticsEnabled : readCachedErrorReportingEnabled(),
    async (options) => {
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
    captureErrorReport(error, { phase: 'storage-bootstrap', surface: 'web' })
    throw error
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
    .use(PiniaColada)
    .use(i18n)
    .use(Tres)
    .use(trackButtonPlugin)
    // NOTICE:
    // Push to Talk holds Space, but no Web API reports a hardware keyboard.
    // A fine pointer (mouse or trackpad) is the closest live signal. Phones and touch-only tablets lack it.
    // Source: https://www.w3.org/TR/mediaqueries-4/#any-input
    // Remove when stage-web gets a touch hold control.
    .provide(pushToTalkTriggerKey, useMediaQuery('(any-pointer: fine)'))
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
