<script setup lang="ts">
import type { ArtistrySyncPayload } from '@proj-airi/stage-shared'

import { defineInvokeHandler } from '@moeru/eventa'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { themeColorFromValue, useThemeColor } from '@proj-airi/stage-layouts/composables/theme-color'
import { artistrySyncConfig, isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { ToasterRoot } from '@proj-airi/stage-ui/components'
import { updateModelAssetStatus, useInferencePreload } from '@proj-airi/stage-ui/composables'
import { copyArrayBuffer } from '@proj-airi/stage-ui/libs/data-transfer'
import { usePiniaSynced } from '@proj-airi/stage-ui/libs/pinia'
import { connectAnalytics, initializeAnalytics } from '@proj-airi/stage-ui/libs/product-signals'
import { isSherpawModelBundled, setSherpawModelAssetHost } from '@proj-airi/stage-ui/libs/providers/providers/sherpaw/model-assets'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useCharacterOrchestratorStore } from '@proj-airi/stage-ui/stores/character'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useCardViewsStore } from '@proj-airi/stage-ui/stores/chat/card-views'
import { useDevicePermissionsStore } from '@proj-airi/stage-ui/stores/device-permissions'
import { usePluginHostInspectorStore } from '@proj-airi/stage-ui/stores/devtools/plugin-host-debug'
import { useDisplayModelsStore } from '@proj-airi/stage-ui/stores/display-models'
import { useModsServerChannelStore } from '@proj-airi/stage-ui/stores/mods/api/channel-server'
import { useContextBridgeStore } from '@proj-airi/stage-ui/stores/mods/api/context-bridge'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useArtistryStore } from '@proj-airi/stage-ui/stores/modules/artistry'
import { useConsciousnessStore } from '@proj-airi/stage-ui/stores/modules/consciousness'
import { useHearingStore } from '@proj-airi/stage-ui/stores/modules/hearing'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { screenPanelKey, useScreenContextStore, useVisionStore, watchScreenWindow } from '@proj-airi/stage-ui/stores/modules/vision'
import { useOnboardingStore } from '@proj-airi/stage-ui/stores/onboarding'
import { usePerfTracerBridgeStore } from '@proj-airi/stage-ui/stores/perf-tracer-bridge'
import { listProvidersForPluginHost, shouldPublishPluginHostCapabilities } from '@proj-airi/stage-ui/stores/plugin-host-capabilities'
import { useProfilesStore } from '@proj-airi/stage-ui/stores/profiles'
import { useSettings, useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { useSettingsStageModel } from '@proj-airi/stage-ui/stores/settings/stage-model'
import { useTheme } from '@proj-airi/ui'
import { isEqual } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { defineAsyncComponent, onMounted, onUnmounted, provide, ref, shallowRef, watch } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { toast, Toaster } from 'vue-sonner'

import ResizeHandler from './components/ResizeHandler.vue'
import SettingsWindowFrame from './components/Window/settings-window-frame.vue'

import {
  electronGetServerChannelConfig,
  electronGodotStageGetStatus,
  electronGodotStageStatusChanged,
  electronSettingsNavigate,
  i18nGetLocale,
  i18nSetLocale,
} from '../shared/eventa'
import { electronModelAssetCancel, electronModelAssetEnsure, electronModelAssetRemove, electronModelAssetRestore, electronModelAssetsClear, electronModelAssetsList, electronModelAssetStatusChanged } from '../shared/eventa/model-assets'
import {
  electronPluginUpdateCapability,
  pluginProtocolListProviders,
  pluginProtocolListProvidersEventName,
} from '../shared/eventa/plugin/capabilities'
import {
  electronPluginCancelDirectoryImport,
  electronPluginCommitDirectoryImport,
  electronPluginInspect,
  electronPluginList,
  electronPluginLoad,
  electronPluginLoadEnabled,
  electronPluginPrepareDirectoryImport,
  electronPluginSetAutoReload,
  electronPluginSetEnabled,
  electronPluginUnload,
} from '../shared/eventa/plugin/host'
import { electronPluginToolsChanged } from '../shared/eventa/plugin/tools'
import { initializeElectronAuthCallbackBridge } from './bridges/electron-auth-callback'
import { initializeIOTraceHubBridge } from './bridges/io-trace-hub'
import { initializeStageThreeRuntimeTraceBridge } from './bridges/stage-three-runtime-trace'
import { useDevicePermissions } from './composables/use-device-permissions'
import { useLanguage } from './composables/use-language'
import { useFullscreenStore } from './stores/fullscreen'
import { useServerChannelSettingsStore } from './stores/settings/server-channel'
import { useStageWindowLifecycleStore } from './stores/stage-window-lifecycle'
import {
  useTamagotchiBuiltinToolsStore,
  useTamagotchiHomeAssistantStore,
  useTamagotchiMcpToolsStore,
  useTamagotchiPluginToolsStore,
} from './stores/tools'
import { resolveInitialRendererRoutePath, resolveRendererWindowContext } from './window-context'

const { isDark: dark } = useTheme()
const settingsStore = useSettings()
const { language, themeColorsHue, themeColorsHueDynamic } = storeToRefs(settingsStore)
const router = useRouter()
const route = useRoute()
const context = useElectronEventaContext()
// Settings and Chat can share a window. Keep the stop control visible across route changes.
const ScreenAwareness = defineAsyncComponent(() => import('./components/screen-awareness.vue'))
const screenPanel = shallowRef<HTMLElement | null>(null)
const sharingScreen = ref(false)
if (isCustomProvidersDisabled()) {
  provide(screenPanelKey, (element) => {
    screenPanel.value = element instanceof HTMLElement ? element : null
  })
}
// Each window registers the same list. The stage window decides onboarding at startup, and the
// onboarding and settings windows show the permissions.
useDevicePermissionsStore().register(useDevicePermissions())
const listModelAssets = useElectronEventaInvoke(electronModelAssetsList)
const ensureModelAsset = useElectronEventaInvoke(electronModelAssetEnsure)
const cancelModelAsset = useElectronEventaInvoke(electronModelAssetCancel)
const removeModelAsset = useElectronEventaInvoke(electronModelAssetRemove)
const restoreModelAsset = useElectronEventaInvoke(electronModelAssetRestore)
const clearModelAssets = useElectronEventaInvoke(electronModelAssetsClear)
const stopModelAssetStatus = context.value.on(electronModelAssetStatusChanged, (event) => {
  if (event.body && !isSherpawModelBundled(event.body.id))
    updateModelAssetStatus(event.body)
})
setSherpawModelAssetHost({
  fetch: (model, fileName, signal) => fetch(
    `airi-model://assets/${encodeURIComponent(model.id)}/${encodeURIComponent(model.revision)}/${fileName}`,
    { signal },
  ),
  list: listModelAssets,
  ensure: ensureModelAsset,
  cancel: cancelModelAsset,
  remove: removeModelAsset,
  restore: (id, revision, files) => restoreModelAsset({
    id,
    revision,
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, copyArrayBuffer(bytes)] as const)),
  }),
  clear: clearModelAssets,
})
const getMainLocale = useElectronEventaInvoke(i18nGetLocale)
const setLocale = useElectronEventaInvoke(i18nSetLocale)
const windowContext = resolveRendererWindowContext()
const initialRoutePath = resolveInitialRendererRoutePath(route.path)
const chatStore = useChatStore()
const builtinToolsStore = useTamagotchiBuiltinToolsStore()
const homeAssistantStore = useTamagotchiHomeAssistantStore()
const mcpToolsStore = useTamagotchiMcpToolsStore()
const pluginToolsStore = useTamagotchiPluginToolsStore()
const syncedPinia = usePiniaSynced()
if (isCustomProvidersDisabled())
  watchScreenWindow(useScreenContextStore(), syncedPinia)
const isSpotlightWindow = initialRoutePath === '/spotlight'
// The floating chat resizes from its own edges, which keep the edges beside the character in place.
const isFloatingChatWindow = initialRoutePath === '/chat-floating'
// The app menu window covers the work area, so its edges are the edges of the screen.
const isControlsMenuWindow = initialRoutePath === '/controls-menu'
// The page of a card window has edges of its own. They scale the card, so the window keeps the shape of the card.
const isCardWindow = initialRoutePath === '/card-window'
// The fullscreen mode places the main window itself, so its edges offer no resize.
const { active: mainWindowFullscreen } = storeToRefs(useFullscreenStore())
// A window that hosts the fullscreen mode can load on a settings route, after a reload for example. So the windows
// are told apart by the host that the main process names, not by the first route alone.
const isSettingsWindow = !windowContext.fullscreenHost && (initialRoutePath === '/settings' || initialRoutePath.startsWith('/settings/'))
// Every window sends its spans to the hub, so the IO tracer and the trace files have the spans of every window.
const stopIOTraceHubBridge = initializeIOTraceHubBridge(context.value)

async function refreshPluginRuntimeTools() {
  try {
    await pluginToolsStore.refresh()
  }
  catch (error) {
    console.warn('[App] Failed to refresh plugin runtime tools:', error)
  }
}

// Every renderer creates the runtime tool stores for synchronized state. Only
// the main Stage renderer discovers tools and keeps executors.
const stopLeadershipListener = syncedPinia.onLeadershipChange((isLeader) => {
  if (!isLeader || isCustomProvidersDisabled())
    return

  void builtinToolsStore.refresh().catch((error) => {
    console.warn('[App] Failed to refresh built-in runtime tools:', error)
  })
  void mcpToolsStore.refresh().catch((error) => {
    console.warn('[App] Failed to refresh MCP runtime tools:', error)
  })
  void homeAssistantStore.refresh().catch((error) => {
    console.warn('[App] Failed to refresh Home Assistant tools:', error)
  })
  void refreshPluginRuntimeTools()
})

function createFullStageRuntime() {
  const authStore = useAuthStore()
  const onboardingStore = useOnboardingStore()
  const contextBridgeStore = useContextBridgeStore()
  const displayModelsStore = useDisplayModelsStore()
  const serverChannelSettingsStore = useServerChannelSettingsStore()
  const cardStore = useAiriCardStore()
  const serverChannelStore = useModsServerChannelStore()
  const characterOrchestratorStore = useCharacterOrchestratorStore()
  const inferencePreload = useInferencePreload()
  const pluginHostInspectorStore = usePluginHostInspectorStore()
  const stageWindowLifecycleStore = useStageWindowLifecycleStore()
  const settingsAudioDeviceStore = useSettingsAudioDevice()
  const artistryStore = useArtistryStore()
  useConsciousnessStore()
  useHearingStore()
  useSpeechStore()
  useSettingsStageModel()
  useVisionStore()
  if (windowContext.leadership === 'leader-only')
    useCardViewsStore().keep()

  let stopAuthenticatedSetup: (() => void) | undefined
  let stopLoggedOutSetup: (() => void) | undefined

  async function removeAuthenticationProviderConfiguration() {
    if (!syncedPinia.isLeader())
      return

    await cardStore.configureForAuthentication(false)
  }

  function registerAuthenticatedSetup() {
    stopAuthenticatedSetup ??= authStore.onAuthenticated(async () => {
      if (!syncedPinia.isLeader())
        return

      await cardStore.configureForAuthentication(true)
      await onboardingStore.closeAfterAuthentication()
    })
    stopLoggedOutSetup ??= authStore.onLogout(removeAuthenticationProviderConfiguration)
  }

  const { activeProvider, artistryGlobals, activeModel, defaultPromptPrefix, providerOptions } = storeToRefs(artistryStore)
  const getServerChannelConfig = useElectronEventaInvoke(electronGetServerChannelConfig)
  const listPlugins = useElectronEventaInvoke(electronPluginList)
  const preparePluginDirectoryImport = useElectronEventaInvoke(electronPluginPrepareDirectoryImport)
  const commitPluginDirectoryImport = useElectronEventaInvoke(electronPluginCommitDirectoryImport)
  const cancelPluginDirectoryImport = useElectronEventaInvoke(electronPluginCancelDirectoryImport)
  const setPluginEnabled = useElectronEventaInvoke(electronPluginSetEnabled)
  const setPluginAutoReload = useElectronEventaInvoke(electronPluginSetAutoReload)
  const loadEnabledPlugins = useElectronEventaInvoke(electronPluginLoadEnabled)
  const loadPlugin = useElectronEventaInvoke(electronPluginLoad)
  const unloadPlugin = useElectronEventaInvoke(electronPluginUnload)
  const inspectPluginHost = useElectronEventaInvoke(electronPluginInspect)
  const reportPluginCapability = useElectronEventaInvoke(electronPluginUpdateCapability)
  const getGodotStageStatus = useElectronEventaInvoke(electronGodotStageGetStatus)
  const syncArtistryConfig = useElectronEventaInvoke(artistrySyncConfig)
  const usesGodotStage = !!windowContext.fullscreenHost || initialRoutePath.startsWith('/settings')
  const isWidgetsWindow = initialRoutePath === '/widgets'

  function syncGodotStageRenderer(state: { state: 'stopped' | 'starting' | 'running' | 'stopping' | 'error' }) {
    if (state.state === 'running') {
      settingsStore.setStageModelRenderer('godot')
      return
    }

    if ((state.state === 'stopped' || state.state === 'error') && settingsStore.stageModelRenderer === 'godot')
      settingsStore.restoreBuiltInStageModelRenderer()
  }

  usePerfTracerBridgeStore()
  initializeStageThreeRuntimeTraceBridge()
  // The main process returns the callback only to the renderer that started
  // sign-in. Each login-capable window listens locally, while the synchronized
  // auth action still executes once in the main Stage leader.
  initializeElectronAuthCallbackBridge()
  void stageWindowLifecycleStore.initializeWindowLifecycleBridge()

  contextBridgeStore.setSparkNotifyHostRole(isWidgetsWindow ? 'client' : 'main')

  // NOTICE: register plugin host bridge during setup to avoid race with pages using it in immediate watchers.
  pluginHostInspectorStore.setBridge({
    prepareDirectoryImport: () => preparePluginDirectoryImport(),
    commitDirectoryImport: payload => commitPluginDirectoryImport(payload),
    cancelDirectoryImport: payload => cancelPluginDirectoryImport(payload),
    list: () => listPlugins(),
    setEnabled: async (payload) => {
      const result = await setPluginEnabled(payload)
      await refreshPluginRuntimeTools()
      return result
    },
    setAutoReload: payload => setPluginAutoReload(payload),
    loadEnabled: async () => {
      const result = await loadEnabledPlugins()
      await refreshPluginRuntimeTools()
      return result
    },
    load: async (payload) => {
      const result = await loadPlugin(payload)
      await refreshPluginRuntimeTools()
      return result
    },
    unload: async (payload) => {
      const result = await unloadPlugin(payload)
      await refreshPluginRuntimeTools()
      return result
    },
    inspect: () => inspectPluginHost(),
  })

  let lastSyncedArtistryConfig: ArtistrySyncPayload | undefined
  watch([activeProvider, artistryGlobals, activeModel, defaultPromptPrefix, providerOptions], () => {
    if (isCustomProvidersDisabled())
      return
    if (!activeProvider.value)
      return

    const config = JSON.parse(JSON.stringify({
      provider: activeProvider.value,
      globals: artistryGlobals.value,
      model: activeModel.value,
      promptPrefix: defaultPromptPrefix.value,
      options: providerOptions.value,
    })) as ArtistrySyncPayload
    if (isEqual(config, lastSyncedArtistryConfig))
      return

    // Pinia synchronization applies cloned snapshots in every renderer. Keep
    // this IPC bridge edge-triggered so equal snapshots do not repeat IO.
    lastSyncedArtistryConfig = config
    void syncArtistryConfig(config)
  }, { deep: true, immediate: true })

  context.value.on(electronGodotStageStatusChanged, (event) => {
    if (!event.body) {
      return
    }

    syncGodotStageRenderer(event.body)
  })

  context.value.on(electronPluginToolsChanged, () => {
    void refreshPluginRuntimeTools()
  })

  return {
    async initialize() {
      // Only the synced-leader main window owns the app lifecycle (`app_loaded`, `character_switched`,
      // and companion session duration). Secondary full-runtime windows (Settings, Widgets) only sync
      // consent and identity so opening a sub-window never duplicates startup events.
      if (windowContext.leadership === 'leader-only')
        initializeAnalytics()
      else
        connectAnalytics()
      const profilesStore = useProfilesStore()
      await authStore.initialize()
      if (authStore.isAuthenticated && authStore.isSessionVerified) {
        const matched = await profilesStore.reconcileSignedInAccount()
        if (!matched || profilesStore.switching)
          return
      }
      await displayModelsStore.initialize()
      await cardStore.initialize()
      registerAuthenticatedSetup()
      if (!authStore.isAuthenticated)
        await removeAuthenticationProviderConfiguration()

      await displayModelsStore.loadDisplayModelsFromIndexedDB()
      await settingsStore.initializeStageModel()
      await settingsAudioDeviceStore.initialize()

      if (usesGodotStage) {
        try {
          syncGodotStageRenderer(await getGodotStageStatus())
        }
        catch (error) {
          console.warn('[App] Failed to fetch Godot stage status:', error)
        }
      }

      const serverChannelConfig = await getServerChannelConfig()
      serverChannelSettingsStore.tlsConfig = serverChannelConfig.tlsConfig ?? null
      serverChannelSettingsStore.hostname = serverChannelConfig.hostname
      serverChannelSettingsStore.authToken = serverChannelConfig.authToken

      await serverChannelStore.initialize({
        token: serverChannelConfig.authToken || undefined,
        possibleEvents: ['ui:configure'],
      }).catch(err => console.error('Failed to initialize Mods Server Channel in App.vue:', err))
      // Every full-runtime window registers as a chat-ingestion consumer, but chat turns run in the
      // synced leader. Prefer the leader, so external input and its context updates land where the turn runs.
      contextBridgeStore.initialize({ consumerPriority: windowContext.leadership === 'leader-only' ? 1 : 0 })
      if (!isWidgetsWindow) {
        characterOrchestratorStore.initialize(syncedPinia)
      }

      if (!isCustomProvidersDisabled())
        defineInvokeHandler(context.value, pluginProtocolListProviders, async () => listProvidersForPluginHost())

      if (!isCustomProvidersDisabled() && shouldPublishPluginHostCapabilities()) {
        await reportPluginCapability({
          key: pluginProtocolListProvidersEventName,
          state: 'ready',
          metadata: {
            source: 'stage-ui',
          },
        })
      }

      inferencePreload.triggerPreload()
    },
    dispose() {
      stopAuthenticatedSetup?.()
      stopLoggedOutSetup?.()
      characterOrchestratorStore.dispose()
      contextBridgeStore.dispose()
    },
  }
}

const fullStageRuntime = windowContext.stageRuntime === 'full'
  ? createFullStageRuntime()
  : null
// A minimal window sends events too. They must follow the account and the consent of the app.
if (!fullStageRuntime)
  connectAnalytics()
// A minimal chat window shows the live reply of the turn that the main window runs.
// The full runtime starts the whole context bridge, which includes this view.
const chatStreamView = !fullStageRuntime && (initialRoutePath === '/chat' || isFloatingChatWindow)
  ? useContextBridgeStore()
  : null
// The conversation list and the character switcher of a minimal chat window show character avatars from the display
// model list. The full runtime reads that list with the rest of the stage.
const chatWindowDisplayModels = chatStreamView ? useDisplayModelsStore() : null

const { restore: restoreLocale } = useLanguage(language, getMainLocale, setLocale)

const { updateThemeColor } = useThemeColor(themeColorFromValue({ light: 'rgb(255 255 255)', dark: 'rgb(18 18 18)' }))
watch(dark, () => updateThemeColor(), { immediate: true })
watch(route, () => updateThemeColor(), { immediate: true })
onMounted(() => updateThemeColor())

if (isSettingsWindow) {
  context.value.on(electronSettingsNavigate, (event) => {
    const targetRoute = event?.body?.route
    if (!targetRoute || route.fullPath === targetRoute) {
      return
    }

    void router.push(targetRoute).catch((error) => {
      console.warn('Failed to navigate settings window:', error)
    })
  })
}

onMounted(async () => {
  void listModelAssets().then((statuses) => {
    for (const status of statuses) {
      if (!isSherpawModelBundled(status.id))
        updateModelAssetStatus(status)
    }
  }).catch(error => console.warn('Failed to read model asset status:', error))

  // NOTICE: Issue #1658
  // When Electron restarts, renderer localStorage may not be flushed to disk.
  // The store's onMounted hook falls back to navigator.language, which triggers
  // watch(language) and overwrites the main-process config with the OS locale.
  // We must restore the correct locale from main process before allowing sync.
  // https://github.com/moeru-ai/airi/issues/1658
  await restoreLocale()

  await chatStore.initialize(syncedPinia)

  await fullStageRuntime?.initialize()
  await chatWindowDisplayModels?.loadDisplayModelsFromIndexedDB()
  await chatStreamView?.initializeStreamView()
})

watch(themeColorsHue, () => {
  document.documentElement.style.setProperty('--chromatic-hue', themeColorsHue.value.toString())
}, { immediate: true })

watch(themeColorsHueDynamic, () => {
  document.documentElement.classList.toggle('dynamic-hue', themeColorsHueDynamic.value)
}, { immediate: true })

onUnmounted(() => {
  stopIOTraceHubBridge()
  stopModelAssetStatus()
  stopLeadershipListener?.()
  chatStore.dispose()
  fullStageRuntime?.dispose()
  void chatStreamView?.dispose()
})
</script>

<template>
  <ToasterRoot @close="id => toast.dismiss(id)">
    <Toaster />
  </ToasterRoot>
  <ResizeHandler v-if="!isSpotlightWindow && !isFloatingChatWindow && !isControlsMenuWindow && !isCardWindow && !mainWindowFullscreen" />
  <SettingsWindowFrame :enabled="!windowContext.fullscreenHost">
    <RouterView />
  </SettingsWindowFrame>
  <ScreenAwareness
    v-if="screenPanel || sharingScreen"
    v-model:active="sharingScreen"
    :panel="screenPanel"
  />
</template>

<style>
/* We need this to properly animate the CSS variable */
@property --chromatic-hue {
  syntax: '<number>';
  initial-value: 0;
  inherits: true;
}

@keyframes hue-anim {
  from {
    --chromatic-hue: 0;
  }
  to {
    --chromatic-hue: 360;
  }
}

.dynamic-hue {
  animation: hue-anim 10s linear infinite;
}
</style>
