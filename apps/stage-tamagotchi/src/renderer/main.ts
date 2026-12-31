import type { Plugin } from 'vue'
import type { RouteRecordRaw } from 'vue-router'

import Tres from '@tresjs/core'

import { autoAnimatePlugin } from '@formkit/auto-animate/vue'
import { defineInvoke } from '@moeru/eventa'
import { PiniaColada } from '@pinia/colada'
import { getElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { settingsSearchModules } from '@proj-airi/stage-pages/settings-search'
import { localClientKey } from '@proj-airi/stage-shared/memory-policy'
import { bootstrapClientStorage, registerProfileReloadHandler } from '@proj-airi/stage-shared/storage'
import { backdropSurfaceHostKey } from '@proj-airi/stage-ui/composables/backdrop-surface'
import { pushToTalkTriggerKey } from '@proj-airi/stage-ui/composables/push-to-talk-trigger'
import { trackButtonPlugin } from '@proj-airi/stage-ui/directives/track-button'
import { browserAuthorizationHandler, registerAuthorizationHandler, registerAuthSessionBackend } from '@proj-airi/stage-ui/libs/auth'
import { registerFeatureFlagClientVersionProvider } from '@proj-airi/stage-ui/libs/feature-flags'
import { piniaPluginTracing, setupSynced } from '@proj-airi/stage-ui/libs/pinia'
import {
  captureErrorReport,
  configureAnalyticsAdapter,
  readCachedErrorReportingEnabled,
  startErrorReporting,
} from '@proj-airi/stage-ui/libs/product-signals'
import { settingsSearch } from '@proj-airi/stage-ui/libs/settings-search'
import { registerConversationMemory } from '@proj-airi/stage-ui/stores/chat/native-memory'
import { useSettingsAnalytics } from '@proj-airi/stage-ui/stores/settings/analytics'
import { MotionPlugin } from '@vueuse/motion'
import { createPinia } from 'pinia'
import { setupLayouts } from 'virtual:generated-layouts'
import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import { handleHotUpdate, routes } from 'vue-router/auto-routes'

import App from './App.vue'

import {
  electronAppGetLegacyArtistryConfig,
  electronAppGetVersion,
  electronAppReloadWindows,
  electronWindowBackdropUpdate,
} from '../shared/eventa'
import { memoryCommitted, memoryDelivery, memoryExchange, memoryInvalidate, memoryRead, memoryRelease, memoryRetire, memoryRoute, memoryTool } from '../shared/eventa/memory'
import { nestFullscreenSurfaces } from './components/fullscreen/surfaces'
import { useLocalMemory } from './composables/local-memory'
import { createWindowBackdropHost } from './composables/window-backdrop'
import { createElectronMainAuthBackend } from './libs/electron-auth-backend'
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
registerAuthSessionBackend(createElectronMainAuthBackend(getElectronEventaContext()))
const releaseMemory = defineInvoke(getElectronEventaContext(), memoryRelease)
const routeMemory = defineInvoke(getElectronEventaContext(), memoryRoute)
const committedMemory = defineInvoke(getElectronEventaContext(), memoryCommitted)
const retire = defineInvoke(getElectronEventaContext(), memoryRetire)
const invalidate = defineInvoke(getElectronEventaContext(), memoryInvalidate)
const exchange = defineInvoke(getElectronEventaContext(), memoryExchange)
const deliver = defineInvoke(getElectronEventaContext(), memoryDelivery)
const readMemoryStream = defineInvoke(getElectronEventaContext(), memoryRead)
const approveTool = defineInvoke(getElectronEventaContext(), memoryTool)
registerConversationMemory({
  async approveTool(generation, name, input) {
    const action = JSON.stringify({ name, input })
    return action.length <= 2048 && await approveTool({ generation, action })
  },
  async deliver(generation, user, text, request, selection, shared) {
    if (request.method !== 'POST' || !request.headers.get('content-type')?.startsWith('application/json'))
      return fetch(request, { redirect: 'error' })
    const body = await request.clone().text()
    if (body.length > 131072)
      return fetch(request, { redirect: 'error' })
    const { signal } = request
    const result = await deliver({ generation, user, text, selection, endpoint: request.url, body, headers: Object.fromEntries(request.headers) }, { signal })
    if (!result)
      return fetch(request, { redirect: 'error' })
    const { stream, status, contentType, retryAfter } = result
    if (result.shared)
      shared()
    const response = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunk = await readMemoryStream({ stream }, { signal })
        if (chunk === undefined)
          controller.close()
        else
          controller.enqueue(Uint8Array.from(atob(chunk), char => char.charCodeAt(0)))
      },
      async cancel() {
        await readMemoryStream({ stream, cancel: true })
      },
    })
    const headers = new Headers({ 'Content-Type': contentType })
    if (retryAfter)
      headers.set('Retry-After', retryAfter)
    return new Response(response, { status, headers })
  },
  retire: (scope, ids, whole) => retire({ scope, ids, whole }),
  invalidate: (session, next) => invalidate({ session, next }),
  exchange: import.meta.env.MODE === 'memory-test'
    ? async (generation, user, text, request) => {
      if (request.method !== 'POST' || request.url !== 'https://chat.example.invalid/v1/chat/completions')
        throw new Error('Invalid local chat request')
      const body = await request.text()
      request.signal.throwIfAborted()
      const content = await exchange({ generation, user, text, body }, { signal: request.signal })
      request.signal.throwIfAborted()
      const chunk = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    : undefined,
  release: generation => releaseMemory(generation),
  route: (scope, signal, user) => routeMemory({ scope, user }, { signal }),
  committed: (generation, user, assistant, reply) => committedMemory({ generation, user, assistant, reply }, { signal: AbortSignal.timeout(1500) }),
})
const getDesktopAppVersion = useElectronEventaInvoke(electronAppGetVersion)
registerFeatureFlagClientVersionProvider(() => getDesktopAppVersion())

// The settings search lists only what these modules hold. Each module decides at runtime whether it is on.
for (const [name, source] of Object.entries({
  ...settingsSearchModules,
  'modules:home-assistant': () => import('./pages/settings/modules/home-assistant.search'),
  'modules:mcp': () => import('./pages/settings/modules/mcp.search'),
}))
  settingsSearch.provide(name, source)

const windowContext = resolveRendererWindowContext()
const pinia = createPinia()
if (import.meta.env.DEV)
  pinia.use(piniaPluginTracing)

/** The app routes with layouts. A window that hosts the fullscreen mode also routes the surfaces under its own page. */
function windowRoutes(appRoutes: RouteRecordRaw[]) {
  const withLayouts = setupLayouts(appRoutes)
  return windowContext.fullscreenHost ? nestFullscreenSurfaces(withLayouts, windowContext.fullscreenHost) : withLayouts
}

const router = createRouter({
  history: createWebHashHistory(),
  // TODO: vite-plugin-vue-layouts is long deprecated, replace with another layout solution
  routes: windowRoutes(routes as RouteRecordRaw[]),
})

if (import.meta.hot) {
  handleHotUpdate(router, (updatedRoutes) => {
    router.clearRoutes()
    for (const route of windowRoutes(updatedRoutes))
      router.addRoute(route)
  })
}

const reloadAllWindows = useElectronEventaInvoke(electronAppReloadWindows)
const getLegacyArtistryConfig = useElectronEventaInvoke(electronAppGetLegacyArtistryConfig)

async function bootstrap() {
  registerProfileReloadHandler(async () => {
    try {
      await reloadAllWindows()
    }
    catch {
      window.location.reload()
    }
  })

  const app = createApp(App)
  app.provide(localClientKey, useLocalMemory)
  let storageReady = false
  startErrorReporting(
    app,
    () => storageReady ? useSettingsAnalytics(pinia).analyticsEnabled : readCachedErrorReportingEnabled(),
    async (options) => {
      const { createSentryAdapter } = await import('./modules/sentry')
      return createSentryAdapter(options)
    },
  )

  const legacyDesktopArtistry = await getLegacyArtistryConfig().catch(() => null)
  let profile: Awaited<ReturnType<typeof bootstrapClientStorage>>['profile']
  try {
    ({ profile } = await bootstrapClientStorage({ legacyDesktopArtistry }))
    storageReady = true
  }
  catch (error) {
    captureErrorReport(error, { phase: 'storage-bootstrap', surface: 'desktop' })
    throw error
  }

  const synced = setupSynced({ leadership: windowContext.leadership, profileId: profile.id })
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
    // The stage window registers a global hold shortcut. Every window shares this app, so the settings window offers the mode too.
    .provide(pushToTalkTriggerKey, true)
    // Translucent surfaces in every window get native glass where the platform has it.
    .provide(backdropSurfaceHostKey, createWindowBackdropHost(useElectronEventaInvoke(electronWindowBackdropUpdate)))
    .mount('#app')
}

void bootstrap()
