<script setup lang="ts">
import type { ChatHistoryItem } from '../../../../types/chat'
import type { ChatHistoryReplyPayload } from '../reply'

import { isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import InvokedSkills from './invoked-skills.vue'
import ChatReplyQuote from './reply-quote.vue'
import VoiceMessagePlayer from './voice-message-player.vue'

import { useChatAssetUrls } from '../../../../composables/use-chat-asset-urls'
import { chatAssetIdFrom } from '../../../../libs/chat-assets'
import { decodeImageThumbnail } from '../../../../libs/chat-sync/image-thumbnail'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useVoiceControlsStore } from '../../../../stores/voice-controls'
import { MarkdownRenderer } from '../../../markdown'
import { ChatActionMenu } from '../components/action-menu'
import { getChatHistoryItemCopyText } from '../utils'

const props = withDefaults(defineProps<{
  message: Extract<ChatHistoryItem, { role: 'user' }>
  label: string
  replyTarget?: ChatHistoryReplyPayload
  canReply?: boolean
  canDelete?: boolean
  scrollContainer?: HTMLElement | null
  variant?: 'desktop' | 'mobile'
  /** How the bubble paints its background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
  /** Starts the message at the left edge, as on mobile. A narrow history uses it, so the two sides do not share the width. */
  alignStart?: boolean
}>(), {
  canReply: false,
  canDelete: true,
  scrollContainer: null,
  variant: 'desktop',
  surface: 'translucent',
  alignStart: false,
})

const emit = defineEmits<{
  (e: 'copy'): void
  (e: 'delete'): void
  (e: 'reply'): void
}>()

const startsAtLeft = computed(() => props.variant === 'mobile' || props.alignStart)

const { t } = useI18n()
const content = computed(() => {
  const raw = props.message.content
  if (typeof raw === 'string')
    return raw

  if (Array.isArray(raw)) {
    return raw.filter(part => part.type === 'text').map(part => part.text).join('\n')
  }

  return ''
})

const chatSession = useChatSessionStore()
const images = computed(() => {
  const pending = props.message.id ? chatSession.pendingCloudImages[props.message.id] : undefined
  if (pending?.length) {
    return pending.flatMap((thumbnail, key) => {
      const preview = decodeImageThumbnail(thumbnail.hash)
      return preview ? [{ key, preview, width: thumbnail.width, height: thumbnail.height }] : []
    })
  }

  return typeof props.message.content === 'string'
    ? []
    : props.message.content.flatMap((part, key) => part.type === 'image_url' ? [{ key, source: part.image_url.url }] : [])
})
const voiceControls = useVoiceControlsStore()
/** The voice host still transcribes this message after its submit. */
const transcribing = computed(() => voiceControls.messages.some(item => item.id === props.message.id && (item.phase === 'sending' || item.phase === 'transcribing')))
/** Each recording with its transcript, when one was stored. Transcripts follow the audio part order. */
const audio = computed(() => typeof props.message.content === 'string'
  ? []
  : props.message.content.filter(part => part.type === 'input_audio').map(({ input_audio: { data, format } }, index) => ({
      source: chatAssetIdFrom(data) ? data : `data:audio/${format === 'mp3' ? 'mpeg' : 'wav'};base64,${data}`,
      transcript: props.message.audioTranscripts?.[index]?.trim(),
    })))
const assetUrl = useChatAssetUrls(() => [
  ...images.value.map(image => 'source' in image ? image.source : undefined),
  ...audio.value.map(recording => recording.source),
])

/** A message that only holds recordings is a voice message. Its bubble fits the player instead of a text block. */
const voiceOnly = computed(() => audio.value.length > 0 && !images.value.length && !content.value.trim() && !props.replyTarget)

const containerClasses = computed(() => [
  'flex',
  // Mobile and narrow messages all start at the left edge. The gap on the right keeps them from the full width.
  startsAtLeft.value ? 'mr-12 flex-row' : 'ml-12 flex-row-reverse',
])

const boxClasses = computed(() => {
  const spacing = voiceOnly.value
    ? 'px-1.5 py-1.5'
    : props.variant === 'mobile' ? 'px-2 py-1.5 text-sm' : 'px-3 py-2'
  if (props.surface === 'opaque')
    return [spacing, 'bg-neutral-100 shadow-md dark:bg-neutral-800']

  return [
    spacing,
    props.variant === 'mobile'
      ? 'bg-neutral-100/60 backdrop-blur-xl dark:bg-neutral-800/60'
      : 'bg-neutral-100/80 dark:bg-neutral-800/80',
  ]
})
const copyText = computed(() => getChatHistoryItemCopyText(props.message))
</script>

<template>
  <div v-if="message.role === 'user'" :class="['font-cute ph-no-capture', containerClasses]">
    <div :class="['min-w-0 max-w-full flex flex-col gap-1.5', startsAtLeft ? 'items-start' : 'items-end']">
      <ChatActionMenu
        :can-reply="canReply"
        :can-delete="canDelete"
        :copy-text="copyText"
        :placement="alignStart ? 'right' : 'left'"
        :press-feedback-enabled="variant === 'mobile'"
        :scroll-container="scrollContainer"
        @copy="emit('copy')"
        @delete="emit('delete')"
        @reply="emit('reply')"
      >
        <template #default="{ setMeasuredElement }">
          <div
            :ref="setMeasuredElement"
            :class="[
              'chat-message-item-container flex flex-col',
              voiceOnly ? 'rounded-2xl' : 'min-w-20 rounded-xl',
              'h-unset <sm:h-fit',
              'shadow-sm shadow-neutral-200/50 dark:shadow-none',
              boxClasses,
              (isStageWeb() || isStageCapacitor()) && props.variant === 'mobile' ? 'select-none sm:select-auto' : '',
            ]"
          >
            <ChatReplyQuote v-if="replyTarget" :target="replyTarget" />
            <div v-if="variant === 'mobile'">
              <span :class="['inline <sm:hidden text-sm font-normal', 'text-black/60 dark:text-white/65']">{{ label }}</span>
            </div>
            <div v-if="images.length" :class="['flex flex-wrap gap-2 py-2']">
              <img
                v-for="image in images"
                :key="image.key"
                :src="'preview' in image ? image.preview : assetUrl(image.source)"
                :alt="t('stage.chat.images.description')"
                :style="'preview' in image ? { aspectRatio: `${image.width} / ${image.height}`, width: `min(${image.width}px, ${16 * image.width / image.height}rem)` } : undefined"
                :class="['max-h-64 max-w-full rounded-xl', 'preview' in image ? 'object-cover' : 'object-contain']"
              >
            </div>
            <div v-for="(recording, index) in audio" :key="index" :class="['flex flex-col gap-0.5', !voiceOnly && 'py-1']">
              <VoiceMessagePlayer :audio="assetUrl(recording.source)" surface="none" :aria-label="t('stage.chat.voice-message.preview')" />
              <p v-if="recording.transcript" :class="['m-0 max-w-64 px-1 pb-0.5 text-xs leading-snug opacity-75']">
                {{ recording.transcript }}
              </p>
              <p v-else-if="transcribing" :class="['m-0 px-1 pb-0.5 text-xs opacity-60 animate-pulse motion-reduce:animate-none']">
                {{ t('stage.chat.voice-message.transcribing') }}
              </p>
            </div>
            <MarkdownRenderer
              v-if="content"
              :content="content as string"
              class="break-words"
            />
          </div>
        </template>
      </ChatActionMenu>
      <InvokedSkills
        v-if="message.skills?.length"
        :skills="message.skills"
        :align="props.variant === 'mobile' ? 'start' : 'end'"
        :surface="props.surface"
      />
    </div>
  </div>
</template>
