<script setup lang="ts">
import type { IOTraceHubState, IOTraceRecordingState } from '@proj-airi/stage-shared/types/io-trace'

import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { ButtonBar, CheckBar, IconItem, RippleGrid } from '@proj-airi/stage-ui/components'
import { useRippleGridState } from '@proj-airi/stage-ui/composables/use-ripple-grid-state'
import { useSettings, useSettingsDeveloper } from '@proj-airi/stage-ui/stores/settings'
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import { electronOpenDevtoolsWindow, electronOpenEditor, electronOpenMainDevtools, ioTraceHubGet, ioTraceHubSetCollecting, ioTraceRecordingChanged, ioTraceRecordingGet, ioTraceRecordingSetEnabled } from '../../../../shared/eventa'

const { t } = useI18n()
const { lastClickedIndex, setLastClickedIndex } = useRippleGridState()
const settings = useSettings()
const { showToolPayloadsAsJson } = storeToRefs(useSettingsDeveloper())
const router = useRouter()
const eventaContext = useElectronEventaContext()
const getIOTraceRecording = useElectronEventaInvoke(ioTraceRecordingGet)
const setIOTraceRecordingEnabled = useElectronEventaInvoke(ioTraceRecordingSetEnabled)
const ioTraceRecording = ref<IOTraceRecordingState>()
const ioTraceRecordingBusy = ref(false)
const getIOTraceHub = useElectronEventaInvoke(ioTraceHubGet)
const setIOTraceHubCollecting = useElectronEventaInvoke(ioTraceHubSetCollecting)
const ioTraceHub = ref<IOTraceHubState>()
const ioTraceHubBusy = ref(false)

const stopIOTraceRecordingListener = eventaContext.value.on(ioTraceRecordingChanged, (event) => {
  ioTraceRecording.value = event.body
})
onMounted(async () => {
  ioTraceRecording.value = await getIOTraceRecording()
  ioTraceHub.value = await getIOTraceHub()
})
onUnmounted(stopIOTraceRecordingListener)

async function updateIOTraceHubCollecting(collecting: boolean | undefined) {
  ioTraceHubBusy.value = true
  try {
    ioTraceHub.value = await setIOTraceHubCollecting({ collecting: collecting === true })
  }
  finally {
    ioTraceHubBusy.value = false
  }
}

async function updateIOTraceRecording(enabled: boolean | undefined) {
  ioTraceRecordingBusy.value = true
  try {
    ioTraceRecording.value = await setIOTraceRecordingEnabled({ enabled: enabled === true })
  }
  finally {
    ioTraceRecordingBusy.value = false
  }
}

const menu = computed(() => [
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.use-magic-keys.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.use-magic-keys.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/use-magic-keys',
  },
  {
    title: t('tamagotchi.settings.pages.system.developer.sections.section.use-window-mouse.title'),
    description: t('tamagotchi.settings.pages.system.developer.sections.section.use-window-mouse.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/use-window-mouse',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.displays.title'),
    description: t('tamagotchi.settings.devtools.pages.displays.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/use-electron-all-displays',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.widgets-calling.title'),
    description: t('tamagotchi.settings.devtools.pages.widgets-calling.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/widgets-calling',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.context-flow.title'),
    description: t('tamagotchi.settings.devtools.pages.context-flow.description'),
    icon: 'i-solar:chat-square-call-bold-duotone',
    to: '/devtools/context-flow',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.relative-mouse.title'),
    description: t('tamagotchi.settings.devtools.pages.relative-mouse.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/use-electron-relative-mouse',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.providers-transcription-realtime-aliyun-nls.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.providers-transcription-realtime-aliyun-nls.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/providers-transcription-realtime-aliyun-nls',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.beat-sync.title'),
    description: t('tamagotchi.settings.devtools.pages.beat-sync.description'),
    icon: 'i-solar:chart-bold-duotone',
    to: '/devtools/beat-sync',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.live2d-motion.title'),
    description: t('tamagotchi.settings.devtools.pages.live2d-motion.description'),
    icon: 'i-mingcute:game-2-fill',
    to: '/devtools/live2d-motion',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.websocket-inspector.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.websocket-inspector.description'),
    icon: 'i-solar:transfer-horizontal-bold-duotone',
    to: '/devtools/websocket-inspector',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.plugin-host.title'),
    description: t('tamagotchi.settings.devtools.pages.plugin-host.description'),
    icon: 'i-solar:bug-bold-duotone',
    to: '/devtools/plugin-host',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.updater.title'),
    description: t('tamagotchi.settings.devtools.pages.updater.description'),
    icon: 'i-solar:restart-bold-duotone',
    to: '/devtools/updater',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.screen-capture.title'),
    description: t('tamagotchi.settings.devtools.pages.screen-capture.description'),
    icon: 'i-solar:screen-share-bold-duotone',
    to: '/devtools/screen-capture',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.title'),
    description: t('tamagotchi.settings.devtools.pages.live2d-ambient-light.description'),
    icon: 'i-solar:lightbulb-bolt-bold-duotone',
    to: '/devtools/live2d-ambient-light',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.vision-capture.title'),
    description: t('tamagotchi.settings.devtools.pages.vision-capture.description'),
    icon: 'i-solar:eye-closed-bold-duotone',
    to: '/devtools/vision',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.global-shortcut.title'),
    description: t('tamagotchi.settings.devtools.pages.global-shortcut.description'),
    icon: 'i-solar:keyboard-bold-duotone',
    to: '/devtools/global-shortcut',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.presence-bubble.title'),
    description: t('tamagotchi.settings.devtools.pages.presence-bubble.description'),
    icon: 'i-solar:chat-line-line-duotone',
    to: '/devtools/presence-bubble',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.description'),
    icon: 'i-solar:shield-check-bold-duotone',
    to: '/devtools/needs-attention',
  },
])

const openDevTools = useElectronEventaInvoke(electronOpenMainDevtools)
const openDevtoolsWindow = useElectronEventaInvoke(electronOpenDevtoolsWindow)
const openEditor = useElectronEventaInvoke(electronOpenEditor)
</script>

<template>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:settings-minimalistic-outline"
    text="settings.pages.page.developers.open-devtools.title"
    @click="() => openDevTools()"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:pen-new-square-bold-duotone"
    :text="t('tamagotchi.settings.devtools.pages.editor.title')"
    :description="t('tamagotchi.settings.devtools.pages.editor.description')"
    @click="openEditor()"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:code-bold-duotone"
    :text="t('tamagotchi.settings.devtools.pages.markdown-stress.title')"
    :description="t('tamagotchi.settings.devtools.pages.markdown-stress.description')"
    @click="() => openDevtoolsWindow({ key: 'markdown-stress', route: '/devtools/markdown-stress' })"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:chart-2-bold-duotone"
    :text="t('tamagotchi.settings.devtools.pages.io-tracer.title')"
    :description="t('tamagotchi.settings.devtools.pages.io-tracer.description')"
    @click="() => openDevtoolsWindow({ key: 'io-tracer', route: '/devtools/io-tracer', width: 1600, height: 900 })"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <CheckBar
    :model-value="ioTraceHub?.collecting ?? false"
    :disabled="ioTraceHub === undefined || ioTraceHubBusy"
    :class="['mb-2']"
    icon-on="i-solar:history-bold-duotone"
    icon-off="i-solar:history-line-duotone"
    text="tamagotchi.settings.devtools.pages.io-tracer.collection.title"
    description="tamagotchi.settings.devtools.pages.io-tracer.collection.description"
    transition="all ease-in-out duration-250"
    @update:model-value="updateIOTraceHubCollecting"
  />
  <CheckBar
    :model-value="ioTraceRecording?.enabled ?? false"
    :disabled="ioTraceRecording === undefined || ioTraceRecordingBusy"
    :class="['mb-2']"
    icon-on="i-solar:record-circle-bold-duotone"
    icon-off="i-solar:record-circle-line-duotone"
    text="tamagotchi.settings.devtools.pages.io-tracer.recording.title"
    description="tamagotchi.settings.devtools.pages.io-tracer.recording.description"
    transition="all ease-in-out duration-250"
    @update:model-value="updateIOTraceRecording"
  />
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:chart-square-bold-duotone"
    :text="t('tamagotchi.settings.devtools.pages.performance-visualizer.title')"
    :description="t('tamagotchi.settings.devtools.pages.performance-visualizer.description')"
    @click="() => router.push('/devtools/performance-visualizer')"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <CheckBar
    v-model="settings.disableTransitions"
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    text="settings.animations.stage-transitions.title"
  />
  <CheckBar
    v-model="settings.usePageSpecificTransitions"
    :disabled="settings.disableTransitions"
    text="settings.animations.use-page-specific-transitions.title"
    description="settings.animations.use-page-specific-transitions.description"
    :class="['transition-all duration-250 ease-in-out']"
  />
  <CheckBar
    v-model="showToolPayloadsAsJson"
    text="settings.pages.system.sections.section.developer.sections.section.tool-payloads-as-json.title"
    description="settings.pages.system.sections.section.developer.sections.section.tool-payloads-as-json.description"
    :class="['mt-2', 'transition-all duration-250 ease-in-out']"
  />
  <div :class="['flex flex-col gap-4', 'mt-2 pb-12']">
    <RippleGrid
      :items="menu"
      :get-key="item => item.to"
      :columns="1"
      :origin-index="lastClickedIndex"
      :delay-per-unit="50"
      @item-click="({ globalIndex }) => setLastClickedIndex(globalIndex)"
    >
      <template #item="{ item }">
        <IconItem
          :title="item.title"
          :description="item.description"
          :icon="item.icon"
          :to="item.to"
        />
      </template>
    </RippleGrid>
  </div>

  <div
    v-motion
    :class="[
      'text-neutral-200/50 dark:text-neutral-600/20',
      'pointer-events-none fixed top-[65dvh] right--15 z--1',
      'flex items-center justify-center',
    ]"
    :initial="{ scale: 0.9, opacity: 0, rotate: 30 }"
    :enter="{ scale: 1, opacity: 1, rotate: 0 }"
    :duration="250"
  >
    <div :class="['text-60', 'i-solar:code-bold-duotone']" />
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.system.developer.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
