<script setup lang="ts">
import { useStagePush } from '@proj-airi/stage-layouts/composables/use-stage-push'
import { OnboardingDialog, OnboardingStepAnalyticsNotice, StartupOverlay, ToasterPWAUpdateReady, ToasterRoot } from '@proj-airi/stage-ui/components'
import { useInferencePreload } from '@proj-airi/stage-ui/composables'
import { useStartupResourceTimeout } from '@proj-airi/stage-ui/composables/use-startup-resource-timeout'
import { usePiniaSynced } from '@proj-airi/stage-ui/libs/pinia'
import { initializeAnalytics, isAnalyticsAvailableInBuild } from '@proj-airi/stage-ui/libs/product-signals'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useCharacterOrchestratorStore } from '@proj-airi/stage-ui/stores/character'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useDevicePermissionsStore } from '@proj-airi/stage-ui/stores/device-permissions'
import { useDisplayModelsStore } from '@proj-airi/stage-ui/stores/display-models'
import { useModsServerChannelStore } from '@proj-airi/stage-ui/stores/mods/api/channel-server'
import { useContextBridgeStore } from '@proj-airi/stage-ui/stores/mods/api/context-bridge'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useArtistryStore } from '@proj-airi/stage-ui/stores/modules/artistry'
import { useConsciousnessStore } from '@proj-airi/stage-ui/stores/modules/consciousness'
import { useHearingStore } from '@proj-airi/stage-ui/stores/modules/hearing'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useVisionStore } from '@proj-airi/stage-ui/stores/modules/vision'
import { useOnboardingStore } from '@proj-airi/stage-ui/stores/onboarding'
import { useProfilesStore } from '@proj-airi/stage-ui/stores/profiles'
import { useSettings, useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { useSettingsStageModel } from '@proj-airi/stage-ui/stores/settings/stage-model'
import { useStartupResourcesStore } from '@proj-airi/stage-ui/stores/startup-resources'
import { ErrorBoundary, useTheme } from '@proj-airi/ui'
import { StageTransitionGroup } from '@proj-airi/ui-transitions'
import { useElementSize } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterView, useRouter } from 'vue-router'
import { toast, Toaster } from 'vue-sonner'

import PerformanceOverlay from './components/Devtools/PerformanceOverlay.vue'

import { useDevicePermissions } from './composables/device-permissions'
import { useLocalLauncher } from './composables/local-launcher'
import { usePWAStore } from './stores/pwa'

const pwa = usePWAStore()
const { status: pwaStatus, progress: pwaProgress, isPromptVisible: pwaPromptVisible, promptLayout: pwaPromptLayout } = storeToRefs(pwa)
/** On the phone stage, the side drawer pushes the island with the stage. */
const stagePush = useStagePush()
/** The prompt slides in from the edge that it stands at. The 400 ms of its transition are its own timing. */
const pwaPromptOffscreen = computed(() => pwaPromptLayout.value === 'mobile' ? '-translate-y-full opacity-0' : 'translate-y-full opacity-0')

/**
 * Where the toaster stands, as its own list says: the offsets and the layer that vue-sonner gives it. The list stays in
 * the page also without toasts. The update prompt stands where the toasts stand, so it follows the toaster and has no
 * numbers of its own.
 */
const toasterPlace = shallowRef<{ right: string, bottom: string, mobileTop: string, mobileLeft: string, mobileRight: string, layer: string }>()
function readToasterPlace() {
  const list = document.querySelector<HTMLElement>('[data-sonner-toaster]')
  if (!list)
    return
  const style = getComputedStyle(list)
  const read = (name: string) => style.getPropertyValue(name).trim()
  toasterPlace.value = {
    right: read('--offset-right'),
    bottom: read('--offset-bottom'),
    mobileTop: read('--mobile-offset-top'),
    mobileLeft: read('--mobile-offset-left'),
    mobileRight: read('--mobile-offset-right'),
    layer: style.zIndex,
  }
}
onMounted(readToasterPlace)
watch(pwaPromptVisible, (visible) => {
  if (visible)
    readToasterPlace()
})

const pwaPromptElement = useTemplateRef<HTMLElement>('pwaPrompt')
const { height: pwaPromptHeight } = useElementSize(pwaPromptElement, undefined, { box: 'border-box' })
/** On a phone the island stands where a toast at the top stands. On a wide screen the card stands where the toasts stand. */
const pwaPromptStyle = computed(() => {
  const place = toasterPlace.value
  if (!place)
    return undefined
  return pwaPromptLayout.value === 'mobile'
    ? { top: `calc(${place.mobileTop} + max(env(safe-area-inset-top), 0px))`, left: place.mobileLeft, right: place.mobileRight, zIndex: place.layer }
    : { right: place.right, bottom: place.bottom, zIndex: place.layer }
})
/**
 * On a wide screen the update card stays until the user answers, so the toasts make room above it and it covers none of
 * them. The toaster moves up by the height of the card and by its own gap between toasts.
 */
const toasterStyle = computed(() => pwaPromptVisible.value && pwaPromptLayout.value === 'desktop' && pwaPromptHeight.value > 0
  ? { translate: `0 calc(-1 * (${Math.ceil(pwaPromptHeight.value)}px + var(--gap)))` }
  : undefined)

const contextBridgeStore = useContextBridgeStore()
const authStore = useAuthStore()
const profilesStore = useProfilesStore()
const i18n = useI18n()
const router = useRouter()
const activeRouteTransitionName = ref('')
const displayModelsStore = useDisplayModelsStore()
const settingsStore = useSettings()
const settings = storeToRefs(settingsStore)
const onboardingStore = useOnboardingStore()
// The onboarding reads the permissions of the host, so they register before it decides whether to show.
useDevicePermissionsStore().register(useDevicePermissions())
const chatStore = useChatStore()
const syncedPinia = usePiniaSynced()
const serverChannelStore = useModsServerChannelStore()
const characterOrchestratorStore = useCharacterOrchestratorStore()
const settingsAudioDeviceStore = useSettingsAudioDevice()
const { showingSetup } = storeToRefs(onboardingStore)
const { isDark } = useTheme()
const cardStore = useAiriCardStore()
useArtistryStore()
useConsciousnessStore()
useHearingStore()
useSpeechStore()
useSettingsStageModel()
useVisionStore()
const configureLocalLauncher = import.meta.env.DEV && import.meta.env.VITE_LOCAL_LAUNCHER === 'true' ? useLocalLauncher() : undefined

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
    if (authStore.isSessionVerified && !(await profilesStore.reconcileSignedInAccount()))
      return

    await cardStore.configureForAuthentication(true)
    await onboardingStore.closeAfterAuthentication()
  })
  stopLoggedOutSetup ??= authStore.onLogout(removeAuthenticationProviderConfiguration)
}

const inferencePreload = useInferencePreload()
const startup = useStartupResourcesStore()
startup.reset()
startup.register(['auth', 'modelIndex', 'card', 'chat', 'services', 'modelData', 'modelSelection', 'audio', 'route', 'model'])
useStartupResourceTimeout('model', 120_000, () => i18n.t('stage.startup.model-timeout'))
const startupOnboarding = ref(false)
watch(showingSetup, (visible) => {
  if (!visible)
    startupOnboarding.value = false
})

// Defined in `styles/main.css`, so they follow the theme hue (including `dynamic-hue`) and dark mode.
const primaryColor = 'var(--stage-transition-primary)'
const secondaryColor = 'var(--stage-transition-secondary)'
const tertiaryColor = 'var(--stage-transition-tertiary)'

const colors = computed(() => {
  return [primaryColor, secondaryColor, tertiaryColor, isDark.value ? '#121212' : '#FFFFFF']
})

router.beforeEach((to, from) => {
  if (typeof to.meta.transition === 'string') {
    activeRouteTransitionName.value = to.meta.transition
    return
  }

  if (typeof from.meta.transition !== 'string') {
    activeRouteTransitionName.value = ''
    return
  }

  activeRouteTransitionName.value = typeof from.meta.transitionBack === 'string'
    ? from.meta.transitionBack
    : from.meta.transition
})

const onboardingExtraSteps = computed(() => {
  return isAnalyticsAvailableInBuild()
    ? [{ id: 'analytics-notice', component: OnboardingStepAnalyticsNotice }]
    : []
})

watch(settings.language, (language) => {
  if (!language)
    return
  i18n.locale.value = language
  document.documentElement.lang = i18n.locale.value
}, { immediate: true })

watch(settings.themeColorsHue, () => {
  document.documentElement.style.setProperty('--chromatic-hue', settings.themeColorsHue.value.toString())
}, { immediate: true })

watch(settings.themeColorsHueDynamic, () => {
  document.documentElement.classList.toggle('dynamic-hue', settings.themeColorsHueDynamic.value)
}, { immediate: true })

async function loadStartup() {
  try {
    initializeAnalytics()
    let profileReady = true
    await startup.run('auth', async () => {
      await authStore.initialize()
      if (authStore.isAuthenticated && authStore.isSessionVerified)
        profileReady = await profilesStore.reconcileSignedInAccount()
    })
    if (!profileReady)
      return
    await startup.run('modelIndex', () => displayModelsStore.initialize())
    await startup.run('card', async () => {
      await cardStore.initialize()
      registerAuthenticatedSetup()
      if (!authStore.isAuthenticated)
        await removeAuthenticationProviderConfiguration()
    })
    await startup.run('chat', () => chatStore.initialize(syncedPinia))
    await startup.run('services', () => {
      void serverChannelStore.initialize({ possibleEvents: ['ui:configure'] }).catch(error => console.error('Mods server initialization failed:', error))
      contextBridgeStore.initialize()
      characterOrchestratorStore.initialize(syncedPinia)
    })
    await startup.run('modelData', () => displayModelsStore.loadDisplayModelsFromIndexedDB())
    await startup.run('modelSelection', () => settingsStore.initializeStageModel())
    await startup.run('audio', () => settingsAudioDeviceStore.initialize())
    await configureLocalLauncher?.()
    inferencePreload.triggerPreload()
  }
  catch (error) {
    console.error('Startup failed:', error)
  }
}

onMounted(() => {
  void startup.run('route', () => router.isReady()).catch(error => console.error('Initial route failed:', error))
  void loadStartup()
})

watch(() => [startup.resources.find(resource => resource.id === 'modelSelection')?.status, startup.resources.find(resource => resource.id === 'route')?.status], ([selection, route]) => {
  if (selection !== 'ready' || route !== 'ready' || startup.resources.find(resource => resource.id === 'model')?.status !== 'queued')
    return
  if (router.currentRoute.value.name !== 'IndexScenePage' || settings.stageModelRenderer.value === 'disabled' || !settings.stageModelSelectedUrl.value)
    startup.skip('model')
  else
    startup.start('model')
})

onUnmounted(() => {
  stopAuthenticatedSetup?.()
  stopLoggedOutSetup?.()
  chatStore.dispose()
  characterOrchestratorStore.dispose()
  contextBridgeStore.dispose()
})

function continueWithoutModel() {
  settingsStore.setStageModelRenderer('disabled')
  startup.skip('model')
}

const startupFinished = ref(false)

function openOnboardingAfterStartup() {
  startupFinished.value = true
  if (router.currentRoute.value.meta.onboarding === false)
    return

  if (onboardingStore.needsOnboarding) {
    startupOnboarding.value = true
    onboardingStore.showingSetup = true
  }
}

// Sign-in leaves the page and returns on the callback route, which shows no onboarding. The steps that sign-in
// does not finish, for example permissions, open when the callback goes on to the stage.
watch(() => router.currentRoute.value.meta.onboarding, (onboarding, previous) => {
  if (startupFinished.value && previous === false && onboarding !== false)
    openOnboardingAfterStartup()
})
</script>

<template>
  <StartupOverlay logo-src="/favicon.svg" @finished="openOnboardingAfterStartup" @skip-model="continueWithoutModel">
    <StageTransitionGroup
      :primary-color="primaryColor"
      :secondary-color="secondaryColor"
      :tertiary-color="tertiaryColor"
      :colors="colors"
      :z-index="100"
      :disable-transitions="settings.disableTransitions.value"
      :use-page-specific-transitions="settings.usePageSpecificTransitions.value"
    >
      <RouterView v-slot="{ Component, route }">
        <Transition
          :name="activeRouteTransitionName"
          mode="out-in"
        >
          <div :key="route.path" :class="['h-full w-full']">
            <ErrorBoundary
              title="Something went wrong while rendering this page."
              @error="(err, _, info) => console.error('[ErrorBoundary]', info, err)"
            >
              <component :is="Component" />
            </ErrorBoundary>
          </div>
        </Transition>
      </RouterView>
    </StageTransitionGroup>

    <ToasterRoot @close="id => toast.dismiss(id)">
      <Toaster
        :theme="isDark ? 'dark' : 'light'"
        :mobile-offset="{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)', left: '16px', right: '16px' }"
        :style="toasterStyle"
      />
    </ToasterRoot>

    <!--
      The update prompt stays until the user answers, and its height changes with its state, so it has a layer of its own
      instead of a toast: a toast spans the whole top of a phone and keeps its first height. It stands where the toasts
      stand, as the toaster reports it. On a phone only the island takes the pointer, so the buttons beside it work.
    -->
    <Transition
      enter-active-class="transition-[transform,opacity] duration-400 ease-[ease] motion-reduce:transition-none"
      leave-active-class="transition-[transform,opacity] duration-400 ease-[ease] motion-reduce:transition-none"
      :enter-from-class="pwaPromptOffscreen"
      :leave-to-class="pwaPromptOffscreen"
    >
      <div
        v-if="pwaPromptVisible"
        ref="pwaPrompt"
        :style="pwaPromptStyle"
        :class="['fixed', pwaPromptLayout === 'mobile' ? 'pointer-events-none' : '']"
      >
        <div :style="pwaPromptLayout === 'mobile' ? stagePush : undefined">
          <ToasterPWAUpdateReady
            :status="pwaStatus === 'idle' ? 'ready' : pwaStatus"
            :progress="pwaProgress"
            :layout="pwaPromptLayout"
            @update="pwa.acceptUpdate()"
            @dismiss="pwa.dismissPrompt()"
            @retry="pwa.retryUpdate()"
          />
        </div>
      </div>
    </Transition>

    <!-- First Time Setup Dialog -->
    <OnboardingDialog
      v-model="showingSetup"
      :scale-background="false"
      :instant-open="startupOnboarding"
      :extra-steps="onboardingExtraSteps"
      @configured="showingSetup = false"
    />

    <PerformanceOverlay />
  </StartupOverlay>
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
