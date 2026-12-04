<script setup lang="ts">
import type { ChatHistoryItem } from '../../../../types/chat'
import type { ChatHistoryReplyPayload } from '../reply'

import { isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { computed, shallowReactive, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import InvokedSkills from './invoked-skills.vue'
import ChatReplyQuote from './reply-quote.vue'
import VoiceMessagePlayer from './voice-message-player.vue'

import { useChatAssetUrls } from '../../../../composables/use-chat-asset-urls'
import { chatAssetIdFrom } from '../../../../libs/chat-assets'
import { decodeImageThumbnail, pendingCloudThumbnails } from '../../../../libs/chat-sync/image-thumbnail'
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

interface DecodedThumbnail {
  url: string
  width: number
  height: number
}

const emptySources: readonly string[] = Object.freeze([])
const emptyThumbnails: readonly (DecodedThumbnail | undefined)[] = Object.freeze([])
/** Stored messages reference their images and recordings. A message from before asset references holds the bytes. */
const images = useChatAssetUrls(() => typeof props.message.content === 'string'
  ? emptySources
  : props.message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url))
// Latch pending previews locally so the ThumbHash backdrop stays visible across
// IndexedDB read and image decode while the downloaded original fades in.
const latchedThumbnails = shallowRef<readonly (DecodedThumbnail | undefined)[]>(emptyThumbnails)
const decodedImages = shallowReactive(new Set<string>())

watch(
  () => [props.message.id, props.message.id ? pendingCloudThumbnails.get(props.message.id) : undefined] as const,
  ([id, pending], previous) => {
    if (id !== previous?.[0]) {
      latchedThumbnails.value = emptyThumbnails
      decodedImages.clear()
    }
    if (!pending?.length)
      return

    const decoded = pending.map((thumbnail) => {
      const url = thumbnail ? decodeImageThumbnail(thumbnail.hash) : undefined
      return thumbnail && url ? { url, width: thumbnail.width, height: thumbnail.height } : undefined
    })
    if (decoded.some(Boolean))
      latchedThumbnails.value = decoded
  },
  { immediate: true },
)

function markImageDecoded(src: string, event: Event) {
  const image = event.currentTarget
  const messageId = props.message.id
  if (!(image instanceof HTMLImageElement))
    return

  void image.decode().catch(() => undefined).then(() => {
    if (props.message.id === messageId)
      decodedImages.add(src)
  })
}
const voiceControls = useVoiceControlsStore()
/** The voice host still transcribes this message after its submit. */
const transcribing = computed(() => voiceControls.messages.some(item => item.id === props.message.id && (item.phase === 'sending' || item.phase === 'transcribing')))
const audioSources = useChatAssetUrls(() => typeof props.message.content === 'string'
  ? emptySources
  : props.message.content.filter(part => part.type === 'input_audio').map(part => chatAssetIdFrom(part.input_audio.data)
      ? part.input_audio.data
      : `data:audio/${part.input_audio.format === 'mp3' ? 'mpeg' : 'wav'};base64,${part.input_audio.data}`))
/** Each recording with its transcript, when one was stored. Transcripts follow the audio part order. */
const audio = computed(() => audioSources.value.map((source, index) => ({
  source,
  transcript: props.message.audioTranscripts?.[index]?.trim(),
})))

/** A message that only holds recordings is a voice message. Its bubble fits the player instead of a text block. */
const voiceOnly = computed(() => audio.value.length > 0 && !images.value.length && !latchedThumbnails.value.length && !content.value.trim() && !props.replyTarget)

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
            <div v-if="latchedThumbnails.length" :class="['flex flex-wrap gap-2 py-2']">
              <template v-for="(preview, index) in latchedThumbnails" :key="index">
                <div
                  v-if="preview"
                  :role="!images[index] ? 'img' : undefined"
                  :aria-label="!images[index] ? t('stage.chat.images.description') : undefined"
                  :style="{
                    aspectRatio: `${preview.width} / ${preview.height}`,
                    width: `min(${preview.width}px, ${16 * preview.width / preview.height}rem)`,
                    backgroundImage: `url(${preview.url})`,
                  }"
                  :class="[
                    'max-h-64 max-w-full overflow-hidden rounded-xl',
                    'bg-cover bg-center bg-no-repeat',
                  ]"
                >
                  <img
                    v-if="images[index]"
                    :src="images[index]"
                    :alt="t('stage.chat.images.description')"
                    :class="[
                      'block size-full object-contain',
                      'transition-opacity duration-200 ease-out motion-reduce:transition-none',
                      decodedImages.has(images[index]!) ? 'opacity-100' : 'opacity-0',
                    ]"
                    @load="markImageDecoded(images[index]!, $event)"
                  >
                </div>
                <img
                  v-else-if="images[index]"
                  :src="images[index]"
                  :alt="t('stage.chat.images.description')"
                  :class="['max-h-64 max-w-full rounded-xl object-contain']"
                >
              </template>
            </div>
            <div v-else-if="images.length" :class="['flex flex-wrap gap-2 py-2']">
              <img v-for="(image, index) in images" :key="index" :src="image" :alt="t('stage.chat.images.description')" :class="['max-h-64 max-w-full rounded-xl object-contain']">
            </div>
            <div v-for="(recording, index) in audio" :key="index" :class="['flex flex-col gap-0.5', !voiceOnly && 'py-1']">
              <VoiceMessagePlayer :audio="recording.source" surface="none" :aria-label="t('stage.chat.voice-message.preview')" />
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
