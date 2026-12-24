<script setup lang="ts">
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { DropdownMenu, MenuRadioItem, useTheme } from '@proj-airi/ui'
import { DropdownMenuRadioGroup } from 'reka-ui'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import ActionAbout from '../Layouts/InteractiveArea/Actions/About.vue'
import ViewControls from '../Layouts/InteractiveArea/Actions/ViewControls.vue'
import ChatToolbarButton from './ChatToolbarButton.vue'

import { BackgroundDialogPicker } from '../Backgrounds'

const { themeMode, switchToNextTheme } = useTheme()
const { t } = useI18n()

// The button shows the current theme, and its label tells what a press selects.
const themeIcons = {
  light: 'i-solar:sun-2-outline',
  dark: 'i-solar:moon-outline',
  auto: 'i-lucide:contrast',
} as const
const themeLabel = computed(() => ({
  light: t('stage.theme.switch-to-dark'),
  dark: t('stage.theme.switch-to-system'),
  auto: t('stage.theme.switch-to-light'),
})[themeMode.value])

const SEND_MODES = ['enter', 'ctrl-enter', 'double-enter'] as const
type SendMode = (typeof SEND_MODES)[number]

const aboutOpen = ref(false)
const backgroundDialogOpen = ref(false)
const sendMode = useProfileSetting<SendMode>(defineProfileSetting('chat', 'send-mode', { syncGroup: 'preferences' }), 'enter')
const sendModeLabels = computed<Record<SendMode, string>>(() => ({
  'enter': t('stage.send-mode.enter'),
  'ctrl-enter': t('stage.send-mode.ctrl-enter'),
  'double-enter': t('stage.send-mode.double-enter'),
}))
</script>

<template>
  <ActionAbout v-model="aboutOpen" hide-trigger />
  <BackgroundDialogPicker v-model="backgroundDialogOpen" />
  <div :class="['flex justify-end gap-2']">
    <ViewControls />
    <ChatToolbarButton
      :title="t('stage.mobile-tools.background')"
      :aria-label="t('stage.mobile-tools.background')"
      @click="backgroundDialogOpen = true"
    >
      <div :class="['i-solar:gallery-wide-outline size-5']" />
    </ChatToolbarButton>
    <DropdownMenu
      variant="blurry"
      side="top"
      align="end"
      :side-offset="8"
      content-class="min-w-[180px]"
    >
      <template #trigger>
        <ChatToolbarButton
          :title="t('stage.send-mode.title')"
          :aria-label="t('stage.send-mode.title')"
        >
          <div :class="['i-solar:keyboard-outline size-5']" />
        </ChatToolbarButton>
      </template>
      <DropdownMenuRadioGroup v-model="sendMode">
        <MenuRadioItem
          v-for="mode in SEND_MODES"
          :key="mode"
          :value="mode"
        >
          {{ sendModeLabels[mode] }}
        </MenuRadioItem>
      </DropdownMenuRadioGroup>
    </DropdownMenu>
    <ChatToolbarButton
      :title="themeLabel"
      :aria-label="themeLabel"
      @click="switchToNextTheme"
    >
      <Transition name="fade" mode="out-in">
        <div :key="themeMode" :class="[themeIcons[themeMode], 'size-5']" />
      </Transition>
    </ChatToolbarButton>
    <ChatToolbarButton
      data-testid="about-button"
      :title="t('stage.mobile-tools.about')"
      :aria-label="t('stage.mobile-tools.about')"
      @click="aboutOpen = true"
    >
      <div :class="['i-solar:info-circle-outline size-5']" />
    </ChatToolbarButton>
  </div>
</template>
