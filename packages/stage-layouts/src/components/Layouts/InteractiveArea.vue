<script setup lang="ts">
import type { ChatHistoryItem } from '@proj-airi/stage-ui/types/chat'

import { ChatBackgroundTasks, ChatHistory, useSwipeBack } from '@proj-airi/stage-ui/components'
import { ChatComposerNotices, ChatSessionsDrawer, VoiceCallCapsule } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useCharacterPick } from '@proj-airi/stage-ui/composables/use-character-pick'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useChatStreamStore } from '@proj-airi/stage-ui/stores/chat/stream-store'
import { useContextBridgeStore } from '@proj-airi/stage-ui/stores/mods/api/context-bridge'
import { useDeferredMount } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useRouter } from 'vue-router'

import ChatPanelHeader from '../Widgets/chat-panel-header.vue'
import ChatActionButtons from '../Widgets/ChatActionButtons.vue'
import ChatArea from '../Widgets/ChatArea.vue'
import ChatContainer from '../Widgets/ChatContainer.vue'

import { useChatToolCallRerun } from '../../composables/useChatToolCallRerun'
import { useStageChatComposerStore } from '../../stores/chat-composer'

const { isReady } = useDeferredMount()
const chatOrchestrator = useChatStore()
const { activeTurns, backgroundTasks, activeChatArchived: chatArchived } = storeToRefs(chatOrchestrator)
const { activeSessionId, messages } = storeToRefs(useChatSessionStore())
const { streamingMessage } = storeToRefs(useChatStreamStore())
const { isReceivingRemoteStream } = storeToRefs(useContextBridgeStore())

const isLoading = ref(true)
const { composer } = useStageChatComposerStore()
const { clearReplyForMessage, selectReply } = composer
const historyMessages = computed(() => messages.value)
const isActiveSessionSending = computed(() => (
  (activeTurns.value.some(turn => turn.sessionId === activeSessionId.value))
  || isReceivingRemoteStream.value
))
const visibleStreamingMessage = streamingMessage
const { trackChatMessageDeleted } = useAnalytics()
const { rerunToolCall } = useChatToolCallRerun()

async function handleDeleteMessage(payload: { message: ChatHistoryItem, index: number }) {
  const { index, message } = payload
  await chatOrchestrator.deleteMessage({
    sessionId: activeSessionId.value,
    messageId: message?.id,
    index,
  })
  trackChatMessageDeleted({
    source: 'history',
    message_role: message?.role ?? 'unknown',
  })
  clearReplyForMessage(message)
}

async function handleRetryMessage(index: number) {
  await chatOrchestrator.retry({ sessionId: activeSessionId.value, index })
}

const router = useRouter()

/**
 * The panel has two levels: the conversations of the character on the stage, and the open conversation. As in the
 * floating chat, the list pushes in from the start, and a conversation that the list opens pushes in from the end.
 */
const listOpen = shallowRef(false)
const listLevel = useTemplateRef<HTMLElement>('list-level')
const chatLevel = useTemplateRef<HTMLElement>('chat-level')

// A swipe to the right with two fingers goes back from the conversation to the list. The levels follow the fingers.
const { progress: backProgress, tracking: swipingBack } = useSwipeBack({
  level: chatLevel,
  enabled: () => !listOpen.value,
  onBack: () => {
    listOpen.value = true
  },
})

// The level on screen takes the focus, so Escape reaches it. The other level turns inert and would drop the focus.
watch(listOpen, async (open) => {
  await nextTick()
  const level = open ? listLevel.value : chatLevel.value
  if (level && !level.contains(document.activeElement))
    level.focus({ preventScroll: true })
})

const chatArea = useTemplateRef<InstanceType<typeof ChatArea>>('chat-area')
/** Escape in the conversation goes back to the list, when the speech card or a recording did not use it. */
function backOnEscape(event: KeyboardEvent) {
  if (event.isComposing)
    return
  // The recording stops on this Escape, so its state is read before.
  const recording = chatArea.value?.voiceRecording
  // NOTICE:
  // The card and the recording get the key after the panel, so the panel waits for the end of the dispatch.
  // They listen on the window: `voice-presence.vue` and `composer-voice-input.vue` of stage-ui.
  // Remove when they take Escape from the panel.
  setTimeout(() => {
    if (!event.defaultPrevented && !recording)
      listOpen.value = true
  })
}

/** A pick on the rail over the stage shows the list of the conversations. See `useCharacterPick`. */
const { selectCharacter } = useCharacterPick({ onPick: () => {
  listOpen.value = true
} })
defineExpose({ selectCharacter })
</script>

<template>
  <div :class="['flex flex-col gap-3']">
    <ChatContainer :class="['relative min-h-0 flex-1 overflow-hidden']">
      <!--
        The list of the conversations. It steps back to the start under the conversation, and slides in again when it
        opens. A swipe back drives both levels through the states of that slide. Escape that the list does not use goes
        back to the conversation.
      -->
      <div
        ref="list-level"
        tabindex="-1"
        :inert="!listOpen"
        :class="[
          'absolute inset-0 flex flex-col outline-none duration-340 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
          swipingBack ? 'transition-none' : 'transition-[transform,opacity]',
          listOpen ? '' : '-translate-x-1/4 opacity-0',
        ]"
        :style="swipingBack ? { transform: `translateX(${-25 * (1 - backProgress)}%)`, opacity: backProgress } : undefined"
        @keydown.esc="listOpen = false"
      >
        <ChatSessionsDrawer
          v-model="listOpen"
          desktop-mode="inline"
          desktop
          @open-character-settings="characterId => router.push(`/settings/airi-card/${encodeURIComponent(characterId)}`)"
        />
      </div>

      <!-- The conversation stays in the flow, so a host without a height gets the height of the conversation. -->
      <div
        ref="chat-level"
        tabindex="-1"
        :inert="listOpen"
        :class="[
          'relative min-h-0 flex flex-1 flex-col outline-none duration-340 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
          swipingBack ? 'transition-none' : 'transition-transform',
          listOpen ? 'translate-x-full' : '',
        ]"
        :style="swipingBack ? { transform: `translateX(${backProgress * 100}%)` } : undefined"
        @keydown.esc="backOnEscape"
      >
        <div
          v-if="isLoading"
          :class="[
            'absolute left-0 top-0 h-1 w-full overflow-hidden rounded-t-xl',
            'bg-primary-500/20',
          ]"
        >
          <div :class="['animate-scan h-full w-1/3 origin-left', 'bg-primary-500']" />
        </div>
        <ChatPanelHeader @back="listOpen = true" />
        <div
          :class="[
            'relative min-h-0 w-full flex flex-1 flex-col overflow-hidden rounded-lg',
            'px-2 py-4 <md:px-0 <sm:py-2',
            '<md:max-h-[60%]',
          ]"
        >
          <ChatHistory
            v-if="isReady"
            :messages="historyMessages"
            :sending="isActiveSessionSending"
            :streaming-message="visibleStreamingMessage"
            :readonly="chatArchived"
            :class="['h-full']"
            variant="desktop"
            @delete-message="handleDeleteMessage"
            @reply-message="selectReply"
            @retry-message="handleRetryMessage($event.index)"
            @tool-call-rerun="rerunToolCall"
            @vue:mounted="isLoading = false"
          />
        </div>
        <ChatBackgroundTasks :tasks="backgroundTasks" @stop="task => chatOrchestrator.stopBackgroundTask(task.sessionId)" @dismiss="task => chatOrchestrator.dismissBackgroundTask(task.sessionId)" />
        <div :class="['px-2 pb-1 empty:hidden']">
          <ChatComposerNotices />
        </div>
        <ChatArea ref="chat-area" :composer="composer" :generating="isActiveSessionSending" />
      </div>
    </ChatContainer>

    <ChatActionButtons />
    <VoiceCallCapsule />
  </div>
</template>

<style scoped>
@keyframes scan {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(400%);
  }
}

.animate-scan {
  animation: scan 2s infinite linear;
}
</style>
