<script setup lang="ts">
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { BasicButton } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useStopSpeakingButton } from '../../composables/useStopSpeakingButton'

/**
 * The head of the open conversation in the chat panel: a way back to the list of the conversations, the title of the
 * conversation, and the mute button of the speech.
 */
const emit = defineEmits<{
  back: []
}>()

const { t } = useI18n()
const { activeSessionId, sessionMetas } = storeToRefs(useChatSessionStore())
const { speechMuted, toggleSpeechMuted } = useStopSpeakingButton()

const activeSessionTitle = computed(() => {
  // No open conversation, for example on a device without characters, has no title to show.
  if (!activeSessionId.value)
    return ''
  return sessionMetas.value[activeSessionId.value]?.title?.trim()
    || t('stage.chat.sessions.new-chat-fallback')
})
</script>

<template>
  <div
    :class="[
      'h-11 shrink-0 flex items-center gap-1 px-1.5',
      'text-neutral-600 dark:text-neutral-300',
    ]"
  >
    <BasicButton
      size="unset"
      data-testid="conversation-list-button"
      :class="[
        'size-8 shrink-0 rounded-lg outline-none',
        'text-neutral-500 hover:bg-primary-100/60 hover:text-primary-700 dark:text-neutral-400 dark:hover:bg-primary-900/40 dark:hover:text-primary-200',
        'focus-visible:outline-2 focus-visible:outline-primary-500 focus-visible:outline-offset-1',
      ]"
      :title="t('stage.chat.sessions.title')"
      :aria-label="t('stage.chat.sessions.title')"
      @click="emit('back')"
    >
      <span aria-hidden="true" :class="['i-mingcute:left-line size-5']" />
    </BasicButton>

    <span
      data-testid="conversation-title"
      :title="activeSessionTitle"
      :class="['mx-1 min-w-0 flex-1 truncate text-sm font-medium']"
    >
      {{ activeSessionTitle }}
    </span>

    <BasicButton
      size="unset"
      data-testid="speech-mute-button"
      :class="[
        'size-8 shrink-0 rounded-lg outline-none',
        'text-neutral-500 hover:bg-primary-100/60 hover:text-primary-700 dark:text-neutral-400 dark:hover:bg-primary-900/40 dark:hover:text-primary-200',
        'focus-visible:outline-2 focus-visible:outline-primary-500 focus-visible:outline-offset-1',
        speechMuted ? 'bg-primary-100/80 text-primary-700 dark:bg-primary-900/50 dark:text-primary-200' : '',
      ]"
      :title="speechMuted ? t('stage.speech-output.unmute') : t('stage.speech-output.mute')"
      :aria-label="speechMuted ? t('stage.speech-output.unmute') : t('stage.speech-output.mute')"
      :aria-pressed="speechMuted"
      @click="toggleSpeechMuted"
    >
      <span v-if="speechMuted" aria-hidden="true" :class="['i-solar:volume-cross-outline size-5']" />
      <span v-else aria-hidden="true" :class="['i-solar:volume-loud-outline size-5']" />
    </BasicButton>
  </div>
</template>
