import type { Plugin } from 'vue'
import type { RouteRecordRaw } from 'vue-router'

import Tres from '@tresjs/core'

import { autoAnimatePlugin } from '@formkit/auto-animate/vue'
import { PiniaColada } from '@pinia/colada'
import { settingsSearchModules } from '@proj-airi/stage-pages/settings-search'
import { bootstrapClientStorage, registerProfileReloadHandler } from '@proj-airi/stage-shared/storage'
import { pushToTalkTriggerKey } from '@proj-airi/stage-ui/composables/push-to-talk-trigger'
import { trackButtonPlugin } from '@proj-airi/stage-ui/directives/track-button'
import { browserAuthorizationHandler, registerAuthorizationHandler } from '@proj-airi/stage-ui/libs/auth'
import { piniaPluginTracing, setupSynced } from '@proj-airi/stage-ui/libs/pinia'
import { configureAnalyticsAdapter } from '@proj-airi/stage-ui/libs/product-signals'
import { settingsSearch } from '@proj-airi/stage-ui/libs/settings-search'
import { MotionPlugin } from '@vueuse/motion'
import { createPinia } from 'pinia'
import { setupLayouts } from 'virtual:generated-layouts'
import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import { handleHotUpdate, routes } from 'vue-router/auto-routes'

import App from './App.vue'

import { disposeHostContext, initializeHostContext, installExternalNavigation, installMicrophonePermissionStatus } from './host-context'
import { i18n } from './modules/i18n'
import { resolveRendererWindowContext } from './window-context'

import '@unocss/reset/tailwind.css'
import 'splitpanes/dist/splitpanes.css'
import 'vue-sonner/style.css'
import './styles/main.css'
import 'uno.css'
// Fonts
import '@proj-airi/font-chillroundm/index.css'
import '@proj-airi/font-cjkfonts-allseto/index.css'
import '@proj-airi/font-xiaolai/index.css'
import '@fontsource-variable/dm-sans/index.css'
import '@fontsource-variable/jura/index.css'
import '@fontsource-variable/quicksand/index.css'
import '@fontsource-variable/urbanist/index.css'
import '@fontsource-variable/comfortaa/index.css'
import '@fontsource/dm-serif-display/index.css'
import '@fontsource/gugi/index.css'
import '@fontsource/kiwi-maru/index.css'
import '@fontsource/m-plus-rounded-1c/index.css'
import '@fontsource/maple-mono/index.css'
import '@fontsource-variable/nunito/index.css'

configureAnalyticsAdapter(async (options) => {
  const { loadAnalyticsProviders } = await import('@proj-airi/stage-ui/libs/product-signals/providers')
  return loadAnalyticsProviders(options)
})
registerAuthorizationHandler(browserAuthorizationHandler)

// The settings search lists only what these modules hold. Each module decides at runtime whether it is on.
for (const [name, source] of Object.entries({
  ...settingsSearchModules,
  // This data page has no list of downloaded models.
  'settings:data': { routes: ['/settings/data'] },
  'modules:mcp': () => import('./pages/settings/modules/mcp.search'),
}))
  settingsSearch.provide(name, source)

const hostContext = initializeHostContext()
const disposeExternalNavigation = installExternalNavigation()
const disposeMicrophonePermissionStatus = installMicrophonePermissionStatus()
function disposeRendererHost() {
  disposeMicrophonePermissionStatus()
  disposeExternalNavigation()
  disposeHostContext()
}

window.addEventListener('pagehide', disposeRendererHost, { once: true })
if (import.meta.hot)
  import.meta.hot.dispose(disposeRendererHost)

if (import.meta.env.DEV) {
  hostContext.platform.hostWindow.getBounds().then(bounds => console.info('[host-context] Kirie Eventa round trip succeeded.', JSON.stringify(bounds))).catch(error => console.error('[host-context] Kirie Eventa round trip failed.', error))
}

const pinia = createPinia()
const windowContext = resolveRendererWindowContext()
if (import.meta.env.DEV && windowContext.leadership === 'leader-only')
  pinia.use(piniaPluginTracing)

const router = createRouter({
  history: createWebHashHistory(),
  // TODO: vite-plugin-vue-layouts is long deprecated, replace with another layout solution
  routes: setupLayouts(routes as RouteRecordRaw[]),
})

if (import.meta.hot) {
  handleHotUpdate(router, (updatedRoutes) => {
    router.clearRoutes()
    for (const route of setupLayouts(updatedRoutes))
      router.addRoute(route)
  })
}

async function bootstrap() {
  registerProfileReloadHandler(() => window.location.reload())
  const { profile } = await bootstrapClientStorage()
  const synced = setupSynced({ leadership: windowContext.leadership, profileId: profile.id })
  pinia.use(synced.pinia)

  createApp(App)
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
    // The stage window registers a global hold shortcut. Every window shares this app, so the settings window offers the mode too.
    .provide(pushToTalkTriggerKey, true)
    .mount('#app')
}

void bootstrap()
