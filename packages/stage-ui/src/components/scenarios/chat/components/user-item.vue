<script setup lang="ts">
import type { ChatHistoryItem } from '../../../../types/chat'
import type { ChatHistoryReplyPayload } from '../reply'

import { isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import PoppinText from '../../../widgets/poppin-text/PoppinText.web.vue'
import InvokedSkills from './invoked-skills.vue'
import ChatReplyQuote from './reply-quote.vue'
import VoiceMessagePlayer from './voice-message-player.vue'

import { useChatAssetUrls } from '../../../../composables/use-chat-asset-urls'
import { chatAssetIdFrom } from '../../../../libs/chat-assets'
import { cloudImageThumbnails, decodeImageThumbnail } from '../../../../libs/chat-sync/image-thumbnail'
import { useVoiceControlsStore } from '../../../../stores/voice-controls'
import { MarkdownRenderer } from '../../../markdown'
import { createBlurFadeAnimator } from '../../../widgets/poppin-text/animators'
import { ChatActionMenu } from '../components/action-menu'
import { getChatHistoryItemCopyText } from '../utils'

const props = withDefaults(defineProps<{
  message: Extract<ChatHistoryItem, { role: 'user' }>
  label: string
  replyTarget?: ChatHistoryReplyPayload
  canReply?: boolean
  canDelete?: boolean
  variant?: 'desktop' | 'mobile'
  /** How the bubble paints its background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
  /** Starts the message at the left edge, as on mobile. A narrow history uses it, so the two sides do not share the width. */
  alignStart?: boolean
}>(), {
  canReply: false,
  canDelete: true,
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

const emptySources: readonly string[] = Object.freeze([])
/** Stored messages reference their images and recordings. A message from before asset references holds the bytes. */
const images = useChatAssetUrls(() => typeof props.message.content === 'string'
  ? emptySources
  : props.message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url))
const thumbnails = computed(() => {
  const list = props.message.id ? cloudImageThumbnails.get(props.message.id) : undefined
  return list?.map(item => item && { ...item, url: decodeImageThumbnail(item.hash) })
})

function revealImage(event: Event) {
  const image = event.currentTarget
  if (!(image instanceof HTMLImageElement))
    return
  void image.decode().catch(() => undefined).then(() => {
    image.dataset.loaded = ''
  })
}
const voiceControls = useVoiceControlsStore()
/** Live voice message entry on the voice host while sending or transcribing. */
const activeVoiceMessage = computed(() => voiceControls.messages.find(item => item.id === props.message.id && (item.phase === 'sending' || item.phase === 'transcribing')))
/** The voice host still transcribes this message after its submit. */
const transcribing = computed(() => !!activeVoiceMessage.value)
const audioSources = useChatAssetUrls(() => typeof props.message.content === 'string'
  ? emptySources
  : props.message.content.filter(part => part.type === 'input_audio').map(part => chatAssetIdFrom(part.input_audio.data)
      ? part.input_audio.data
      : `data:audio/${part.input_audio.format === 'mp3' ? 'mpeg' : 'wav'};base64,${part.input_audio.data}`))
/** New streaming transcript graphemes fade in with AIRI's blur-fade stagger. Stored transcripts render as ordinary text. */
const appear = createBlurFadeAnimator()
/** Each recording with its transcript, distinguishing stored text from a live streaming transcript on the voice host. */
const audio = computed(() => audioSources.value.map((source, index) => {
  const stored = props.message.audioTranscripts?.[index]?.trim()
  const live = !stored && index === 0 ? activeVoiceMessage.value?.transcript?.trim() : undefined
  return {
    source,
    transcript: stored || live,
    live: !!live,
  }
}))

/** A message that only holds recordings is a voice message. Its bubble fits the player instead of a text block. */
const voiceOnly = computed(() => audio.value.length > 0 && !images.value.length && !thumbnails.value?.length && !content.value.trim() && !props.replyTarget)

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
        @copy="emit('copy')"
        @delete="emit('delete')"
        @reply="emit('reply')"
      >
        <template #default>
          <div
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
            <div v-if="thumbnails?.length" :class="['flex flex-wrap gap-2 py-2']">
              <div
                v-for="(thumb, index) in thumbnails"
                :key="index"
                :style="thumb?.url && { aspectRatio: `${thumb.width} / ${thumb.height}`, width: `min(${thumb.width}px, ${16 * thumb.width / thumb.height}rem)`, backgroundImage: `url(${thumb.url})` }"
                :class="['max-h-64 max-w-full overflow-hidden rounded-xl bg-cover bg-center bg-no-repeat']"
              >
                <img
                  v-if="images[index]"
                  :key="images[index]"
                  :src="images[index]"
                  :alt="t('stage.chat.images.description')"
                  :class="['block size-full object-contain transition-opacity duration-200 ease-out motion-reduce:transition-none', thumb?.url && 'opacity-0 data-[loaded]:opacity-100']"
                  @load="thumb?.url && revealImage($event)"
                >
              </div>
            </div>
            <div v-else-if="images.length" :class="['flex flex-wrap gap-2 py-2']">
              <img v-for="(image, index) in images" :key="index" :src="image" :alt="t('stage.chat.images.description')" :class="['max-h-64 max-w-full rounded-xl object-contain']">
            </div>
            <div v-for="(recording, index) in audio" :key="index" :class="['flex flex-col gap-1', !voiceOnly && 'py-1']">
              <VoiceMessagePlayer :audio="recording.source" surface="none" :aria-label="t('stage.chat.voice-message.preview')" />
              <p
                v-if="recording.transcript"
                data-testid="voice-message-transcript"
                :class="[
                  'm-0 max-w-64 border-t border-neutral-900/8 px-1 pb-0.5 pt-1 text-xs leading-snug opacity-80 dark:border-white/10',
                  transcribing && 'opacity-70',
                ]"
              >
                <PoppinText
                  v-if="recording.live"
                  as="span"
                  inline
                  :text="[{ key: activeVoiceMessage?.id ?? 'voice-message-live', text: recording.transcript }]"
                  :animator="appear"
                />
                <template v-else>
                  {{ recording.transcript }}
                </template>
              </p>
              <p
                v-else-if="transcribing"
                data-testid="voice-message-transcribing"
                :class="['m-0 border-t border-neutral-900/8 px-1 pb-0.5 pt-1 text-xs opacity-60 animate-pulse dark:border-white/10 motion-reduce:animate-none']"
              >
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
