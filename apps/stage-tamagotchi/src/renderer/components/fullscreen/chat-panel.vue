<script setup lang="ts">
import type { ChatDraftHandover } from '../../../shared/eventa'

import { ChatSessionsDrawer } from '@proj-airi/stage-ui/components'
import { useWindowCharacterStore } from '@proj-airi/stage-ui/stores/character'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { storeToRefs } from 'pinia'
import { shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import ChatSpeechMuteButton from '../chat-window/chat-speech-mute-button.vue'
import ChatWindowStyleMenu from '../chat-window/chat-window-style-menu.vue'
import InteractiveArea from '../InteractiveArea.vue'

import { useChatDraftHandover } from '../../composables/use-chat-draft-handover'
import { useFullscreenCarry } from '../../composables/use-fullscreen-carry'
import { useShownChatSessionReport } from '../../composables/use-shown-chat-session'
import { useFullscreenStore } from '../../stores/fullscreen'

// The page of the chat surface: the legacy chat window, inside the fullscreen panel. The header takes the place of its
// title bar, because the panel is not a window to drag.
const { t } = useI18n()
const { windowCharacter } = storeToRefs(useWindowCharacterStore())
const sessionsDrawerOpen = shallowRef(false)
const interactiveArea = useTemplateRef<InstanceType<typeof InteractiveArea>>('interactive-area')

// The panel stays mounted while the mode is open, so a chat mode switch can carry a draft to it more than once.
useChatDraftHandover(interactiveArea)

// The chat carries its unsent draft when the mode moves to another window.
useFullscreenCarry<ChatDraftHandover>('chat', {
  collect: () => interactiveArea.value?.snapshotDraft(),
  restore: async (draft) => {
    await interactiveArea.value?.restoreDraft(draft)
  },
})

const sessions = useChatSessionStore()
const fullscreen = useFullscreenStore()
// The global Push to Talk shortcut of the stage window records for this chat while it shows. The panel stays mounted
// behind another surface, so it reports only while the chat surface is in front.
useShownChatSessionReport(() => fullscreen.surface === 'chat' ? sessions.activeSessionId : '')
</script>

<template>
  <div :class="['h-full w-full flex flex-col', 'bg-neutral-50 dark:bg-neutral-950']">
    <div :class="['flex items-center', 'gap-2', 'px-4 py-2']">
      <button
        type="button"
        :class="[
          'flex cursor-pointer select-none items-center gap-2 rounded-md px-1.5 py-0.5',
          'transition-all duration-200 ease-in-out',
          'hover:bg-neutral-200 dark:hover:bg-neutral-800',
        ]"
        @click="sessionsDrawerOpen = true"
      >
        <div :class="['i-solar:chat-line-bold', 'text-neutral-400 dark:text-neutral-500']" />
        <span :class="['whitespace-nowrap text-sm']">{{ windowCharacter?.name || t('stage.character-switcher.empty') }}</span>
      </button>
      <div :class="['flex-1']" />
      <ChatSpeechMuteButton />
      <ChatWindowStyleMenu />
    </div>
    <InteractiveArea
      ref="interactive-area"
      :class="['min-h-0 w-full flex-1']"
    />
    <ChatSessionsDrawer v-model="sessionsDrawerOpen" />
  </div>
</template>
