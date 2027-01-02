<script setup lang="ts">
import Header from '@proj-airi/stage-layouts/components/Layouts/Header.vue'
import InteractiveArea from '@proj-airi/stage-layouts/components/Layouts/InteractiveArea.vue'
import MobileInteractiveArea from '@proj-airi/stage-layouts/components/Layouts/MobileInteractiveArea.vue'

import { BackgroundProvider } from '@proj-airi/stage-layouts/components/Backgrounds'
import { useBackgroundThemeColor } from '@proj-airi/stage-layouts/composables/theme-color'
import { useBackgroundStore } from '@proj-airi/stage-layouts/stores/background'
import { CharacterRail } from '@proj-airi/stage-ui/components'
import { ViewControlSlider, WidgetStage } from '@proj-airi/stage-ui/components/scenes'
import { useVoiceHoldKey } from '@proj-airi/stage-ui/composables/voice-hold'
import { useVoiceListening, useVoicePushToTalk } from '@proj-airi/stage-ui/composables/voice-input-mode'
import { CLOUD_ANNOUNCEMENTS_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { useSettings } from '@proj-airi/stage-ui/stores/settings'
import { useStartupResourcesStore } from '@proj-airi/stage-ui/stores/startup-resources'
import { breakpointsTailwind, useBreakpoints, useEventListener, useMouse } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { toast } from 'vue-sonner'

const paused = ref(false)
const modelRenderState = ref<'pending' | 'loading' | 'mounted'>('pending')
const modelRenderError = ref<Error>()
const startup = useStartupResourcesStore()
const { t } = useI18n()

watch([modelRenderState, modelRenderError, () => startup.resources.find(resource => resource.id === 'model')?.status], ([state, error, status]) => {
  if (status !== 'loading')
    return
  if (error)
    startup.fail('model', error)
  else if (state === 'mounted')
    startup.complete('model')
})

function markModelFailed(error: Error) {
  modelRenderError.value = error
}

function handleSettingsOpen(open: boolean) {
  paused.value = open
}

const breakpoints = useBreakpoints(breakpointsTailwind)
const isMobile = breakpoints.smaller('md')
const stageViewport = shallowRef({ height: 0, offsetTop: 0 })
const desktopViewportHeight = shallowRef(0)

function syncDesktopViewportHeight() {
  const visualViewport = window.visualViewport
  if (!visualViewport || isMobile.value) {
    desktopViewportHeight.value = 0
    return
  }

  desktopViewportHeight.value = visualViewport.height < window.innerHeight
    ? Math.round(visualViewport.height)
    : 0
}

useEventListener(() => window.visualViewport, 'resize', syncDesktopViewportHeight)
useEventListener(window, 'resize', syncDesktopViewportHeight)
onMounted(() => syncDesktopViewportHeight())

const desktopStageStyle = computed(() => !isMobile.value && desktopViewportHeight.value > 0
  ? { height: `${desktopViewportHeight.value}px` }
  : undefined)
// NOTICE:
// Why: A fixed Stage follows Safari's input pan and moves Live2D with the keyboard.
// Root cause: Safari moves the Visual Viewport before the page receives the new offsetTop value.
// Source: https://bugs.webkit.org/show_bug.cgi?id=265578
// Removal condition: Safari keeps fixed content stable during the input pan.
const stageSurfaceStyle = computed(() => isMobile.value
  ? {
      position: 'fixed' as const,
      inset: '0',
      height: stageViewport.value.height > 0 ? `${stageViewport.value.height}px` : '100dvh',
      transform: `translate3d(0, ${stageViewport.value.offsetTop}px, 0)`,
      willChange: 'transform',
    }
  : undefined)

const backgroundStore = useBackgroundStore()
const { selectedOption, sampledColor } = storeToRefs(backgroundStore)
const backgroundSurface = useTemplateRef<InstanceType<typeof BackgroundProvider>>('backgroundSurface')
const { stageModelRenderer } = storeToRefs(useSettings())

const { syncBackgroundTheme } = useBackgroundThemeColor({ backgroundSurface, selectedOption, sampledColor })
onMounted(() => syncBackgroundTheme())

// Small screens offer no control for continuous listening, so only a voice call listens there.
useVoiceListening({ continuous: () => !isMobile.value })
// The page has no global shortcut, so Push to Talk uses Space while the stage page has focus.
useVoiceHoldKey(useVoicePushToTalk({
  onUnconfigured: () => toast(t('stage.chat.voice-composer.configure-title'), { description: t('stage.chat.voice-composer.configure-description') }),
}))

const { x: mouseX, y: mouseY } = useMouse()
const cursorPosition = computed(() => ({
  x: mouseX.value,
  y: mouseY.value,
}))

const router = useRouter()
const featureFlagsStore = useFeatureFlagsStore()
const announcementsEnabled = computed(() => featureFlagsStore.isEnabled(CLOUD_ANNOUNCEMENTS_FLAG.key))
/** The chat panel opens its list and the last chat of a picked character. See `useCharacterPick`. */
const interactiveArea = useTemplateRef<InstanceType<typeof InteractiveArea>>('interactive-area')
</script>

<template>
  <BackgroundProvider
    ref="backgroundSurface"
    :class="['widgets top-widgets']"
    :background="selectedOption"
    :style="stageSurfaceStyle"
    :top-color="sampledColor"
  >
    <div
      data-testid="mobile-stage-content"
      :style="desktopStageStyle"
      :class="[
        'relative z-2 h-full w-100vw overflow-hidden md:h-100dvh',
        'flex flex-col',
      ]"
    >
      <!-- header -->
      <div :class="['w-full gap-2 px-0 py-1 md:px-3 md:py-3']">
        <Header
          :class="['hidden md:flex']"
          :announcements-client="!isMobile && announcementsEnabled ? 'web' : undefined"
        />
      </div>
      <!-- page -->
      <div :class="['relative min-h-0 flex flex-1 flex-row <md:flex-col']">
        <div :class="['relative min-h-0 min-w-0 flex-1']">
          <div
            v-if="!isMobile || stageModelRenderer !== 'live2d'"
            :class="[
              'absolute left-0 z-15 px-3',
              stageModelRenderer === 'live2d' ? 'top-0 h-full py-[20vh]' : 'top-1/2 -translate-y-1/2',
            ]"
          >
            <ViewControlSlider />
          </div>
          <WidgetStage
            v-model:state="modelRenderState"
            :class="['h-full w-full']"
            :cursor-position="cursorPosition"
            :enable-orbit-controls="!isMobile"
            :paused="paused"
            :no-character-state="false"
            @error="markModelFailed"
            @select-avatar-model="router.push('/settings/models')"
          />
        </div>
        <!-- Keep the character rail and chat panel in the flex row so the stage centers the character in the remaining width. -->
        <div
          v-if="!isMobile"
          :class="['z-16 flex shrink-0 items-stretch gap-3 pb-4 pr-4']"
        >
          <CharacterRail
            variant="island"
            tooltip-side="left"
            editable
            :class="['max-h-[calc(100%-3rem)] self-start']"
            @select="characterId => interactiveArea?.selectCharacter(characterId)"
            @edit="characterId => router.push(`/settings/airi-card/${encodeURIComponent(characterId)}`)"
            @manage="router.push('/settings/airi-card')"
          />
          <InteractiveArea
            ref="interactive-area"
            resizable
            :class="['h-full']"
          />
        </div>
      </div>
    </div>
    <Teleport to="body">
      <MobileInteractiveArea
        v-if="isMobile"
        :announcements-client="announcementsEnabled ? 'web' : undefined"
        @settings-open="handleSettingsOpen"
        @stage-viewport-change="stageViewport = $event"
      />
    </Teleport>
  </BackgroundProvider>
</template>

<route lang="yaml">
name: IndexScenePage
meta:
  layout: stage
  stageTransition:
    name: bubble-wave-out
</route>
