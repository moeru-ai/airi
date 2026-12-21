<script setup lang="ts">
import { CheckBar, IconItem, RippleGrid } from '@proj-airi/stage-ui/components'
import { useRippleGridState } from '@proj-airi/stage-ui/composables/use-ripple-grid-state'
import { useSettings, useSettingsDeveloper } from '@proj-airi/stage-ui/stores/settings'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const { lastClickedIndex, setLastClickedIndex } = useRippleGridState()
const settings = useSettings()
const { showToolPayloadsAsJson } = storeToRefs(useSettingsDeveloper())

const menu = computed(() => [
  {
    title: 'Audio Record',
    description: 'Test Audio related composables',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/audio-record',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.performance-visualizer.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.performance-visualizer.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/performance-visualizer',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.markdown-stress.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.markdown-stress.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/markdown-stress',
  },
  {
    title: 'Background Theme color blending',
    description: 'Test blending & theme',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/background-gradient-blending',
  },
  {
    title: 'Background removal (WebGPU required)',
    description: 'Utility for background removal',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/background-removal',
  },
  {
    title: 'Chat',
    description: 'Chat',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/chat',
  },
  {
    title: 'Gesture Circle (Desktop only)',
    description: 'Test gesture recognition',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/gesture-circle',
  },
  {
    title: 'Image',
    description: 'Image',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/image',
  },
  {
    title: 'Polaroid',
    description: 'Utility for taking shots of models',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/polaroid',
  },
  {
    title: t('tamagotchi.settings.devtools.pages.context-flow.title'),
    description: 'Inspect incoming context updates and outgoing chat stream events',
    icon: 'i-solar:chat-square-call-bold-duotone',
    to: '/devtools/context-flow',
  },
  {
    title: 'WebSocket Inspector',
    description: 'Inspect raw WebSocket traffic',
    icon: 'i-solar:transfer-horizontal-bold-duotone',
    to: '/devtools/websocket-inspector',
  },
  {
    title: 'Web Haptics',
    description: 'Trigger built-in haptic presets and custom pulse patterns',
    icon: 'i-solar:bolt-circle-bold-duotone',
    to: '/devtools/web-haptics',
  },
  {
    title: 'Plugin Host Debug',
    description: 'Inspect plugin host registry and capability state (desktop runtime)',
    icon: 'i-solar:bug-bold-duotone',
    to: '/devtools/plugin-host',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.use-magic-keys.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.use-magic-keys.description'),
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/use-magic-keys',
  },
  {
    title: 'Color extract',
    description: 'Test color extraction',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/vibrant',
  },
  {
    title: 'Aliyun Real-time Transcriber',
    description: 'Stream microphone audio to Aliyun NLS and inspect live transcripts',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/providers-transcription-realtime-aliyun-nls',
  },
  {
    title: 'Performance Playground',
    description: 'VRM expressions + TTS lip sync playground',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/performance-playground',
  },
  {
    title: 'MediaPipe Workshop',
    description: 'Single-person mocap playground (MediaPipe backend) with scheduling knobs',
    icon: 'i-solar:sledgehammer-bold-duotone',
    to: '/devtools/model-driver-mediapipe',
  },
  {
    title: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.title'),
    description: t('settings.pages.system.sections.section.developer.sections.section.needs-attention.description'),
    icon: 'i-solar:shield-check-bold-duotone',
    to: '/devtools/needs-attention',
  },
])
</script>

<template>
  <CheckBar
    v-model="settings.disableTransitions"
    v-motion
    :class="['mb-2', 'transition-all duration-250 ease-in-out']"
    text="settings.animations.stage-transitions.title"
    :initial="{ opacity: 0, y: 10 }"
    :enter="{ opacity: 1, y: 0 }"
    :duration="250 + (19 * 10)"
    :delay="1 * 50"
  />
  <CheckBar
    v-model="settings.usePageSpecificTransitions"
    v-motion
    :disabled="settings.disableTransitions"
    text="settings.animations.use-page-specific-transitions.title"
    description="settings.animations.use-page-specific-transitions.description"
    :initial="{ opacity: 0, y: 10 }"
    :enter="{ opacity: 1, y: 0 }"
    :duration="250 + (20 * 10)"
    :delay="2 * 50"
    :class="['transition-all duration-250 ease-in-out']"
  />
  <CheckBar
    v-model="showToolPayloadsAsJson"
    v-motion
    text="settings.pages.system.sections.section.developer.sections.section.tool-payloads-as-json.title"
    description="settings.pages.system.sections.section.developer.sections.section.tool-payloads-as-json.description"
    :initial="{ opacity: 0, y: 10 }"
    :enter="{ opacity: 1, y: 0 }"
    :duration="250 + (21 * 10)"
    :delay="3 * 50"
    :class="['mt-2', 'transition-all duration-250 ease-in-out']"
  />

  <div :class="['flex flex-col gap-4', 'pb-12']">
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
