<script setup lang="ts">
import { useHostEventaInvoke } from '@proj-airi/stage-host-context'
import { ButtonBar, CheckBar, IconItem, RippleGrid } from '@proj-airi/stage-ui/components'
import { useRippleGridState } from '@proj-airi/stage-ui/composables/use-ripple-grid-state'
import { useSettings, useSettingsDeveloper } from '@proj-airi/stage-ui/stores/settings'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import { electronOpenDevtoolsWindow, electronOpenMainDevtools } from '../../../../shared/eventa'

const { t } = useI18n()
const { lastClickedIndex, setLastClickedIndex } = useRippleGridState()
const settings = useSettings()
const { showToolPayloadsAsJson } = storeToRefs(useSettingsDeveloper())
const router = useRouter()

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

const openWebInspector = useHostEventaInvoke(electronOpenMainDevtools)
const openDevtoolsWindow = useHostEventaInvoke(electronOpenDevtoolsWindow)
</script>

<template>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:settings-minimalistic-outline"
    text="settings.pages.page.developers.open-devtools.title"
    @click="openWebInspector({})"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:code-bold-duotone"
    :text="t('tamagotchi.settings.devtools.pages.markdown-stress.title')"
    :description="t('tamagotchi.settings.devtools.pages.markdown-stress.description')"
    @click="openDevtoolsWindow({ key: 'markdown-stress', route: '/devtools/markdown-stress' })"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
  <ButtonBar
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    icon="i-solar:chart-2-bold-duotone"
    :text="t('tamagotchi.settings.devtools.pages.io-tracer.title')"
    :description="t('tamagotchi.settings.devtools.pages.io-tracer.description')"
    @click="openDevtoolsWindow({ key: 'io-tracer', route: '/devtools/io-tracer', width: 1600, height: 900 })"
  >
    {{ t('settings.pages.page.developers.open-devtools.button') }}
  </ButtonBar>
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
