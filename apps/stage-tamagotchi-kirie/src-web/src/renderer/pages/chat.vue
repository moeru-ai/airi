<script setup lang="ts">
import { ChatSessionsDrawer } from '@proj-airi/stage-ui/components'
import { useWindowCharacterStore } from '@proj-airi/stage-ui/stores/character'
import { storeToRefs } from 'pinia'
import { shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import ChatSpeechMuteButton from '../components/chat-window/chat-speech-mute-button.vue'
import ChatWindowStyleMenu from '../components/chat-window/chat-window-style-menu.vue'
import InteractiveArea from '../components/InteractiveArea.vue'
import WindowTitleBar from '../components/Window/TitleBar.vue'
import ChatPageShell from './components/chat-page-shell.vue'

import { chatHeaderButtonClass } from '../components/chat-window/chat-header-button'
import { useChatDraftHandover } from '../composables/use-chat-draft-handover'

const { windowCharacter } = storeToRefs(useWindowCharacterStore())
const sessionsDrawerOpen = shallowRef(false)
const interactiveArea = useTemplateRef<InstanceType<typeof InteractiveArea>>('interactive-area')
const { t } = useI18n()

useChatDraftHandover(interactiveArea)
</script>

<template>
  <ChatPageShell>
    <WindowTitleBar
      :title="windowCharacter?.name || 'AIRI'"
      icon="i-solar:chat-line-bold"
      @title-click="sessionsDrawerOpen = true"
    >
      <template #actions>
        <button
          data-testid="conversation-selector-button"
          :class="chatHeaderButtonClass('plain')"
          :title="t('stage.chat.sessions.title')"
          :aria-label="t('stage.chat.sessions.title')"
          @click="sessionsDrawerOpen = true"
        >
          <div :class="['i-solar:chat-line-bold-duotone']" />
        </button>
        <ChatSpeechMuteButton />
        <ChatWindowStyleMenu />
      </template>
    </WindowTitleBar>
    <InteractiveArea
      ref="interactive-area"
      :class="['interaction-area block h-full w-full', 'transition-opacity duration-250']"
    />
    <ChatSessionsDrawer v-model="sessionsDrawerOpen" />
  </ChatPageShell>
</template>

<route lang="yaml">
meta:
  layout: stage
</route>
