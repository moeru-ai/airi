<script setup lang="ts">
import type { VirtualizerHandle } from 'virtua/vue'
import type { Component } from 'vue'

import type { ChatToolCallRerunEvent, ToolCallRerunRequest } from '../../../../stores/tool-call-rerun'
import type { ChatHistoryItem, StreamingAssistantMessage } from '../../../../types/chat'
import type { ChatSendFlight } from '../composables/chat-send-flight'
import type { ChatHistoryReplyPayload } from '../reply'
import type { ChatToolCallRendererRegistry, ChatToolCallWidgetRegistry } from './tool-call-renderer'

import { useIntervalFn, useNow } from '@vueuse/core'
import { Virtualizer } from 'virtua/vue'
import { computed, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import JournalPreviewModal from '../JournalPreviewModal.vue'
import ChatAssistantItem from './assistant-item.vue'
import ChatHistoryScrollContainer from './chat-history-scroll-container.vue'
import ChatErrorItem from './error-item.vue'
import ChatHistoryMessageFrame from './history-message-frame.vue'
import ChatHistoryTimeSeparator from './history-time-separator.vue'
import ChatNoticeItem from './notice-item.vue'
import ChatUserItem from './user-item.vue'

import { retrySource } from '../../../../stores/chat/retry'
import { useChatHistoryScroll } from '../composables/use-chat-history-scroll'
import { useChatHistoryTopFade } from '../composables/use-chat-history-top-fade'
import { useVirtualizerBottomAlignment, useVirtualizerScroll } from '../composables/use-virtualizer-scroll'
import { useRecipeCardRegistrations } from '../recipe-cards'
import { getChatHistoryItemCopyText, getChatHistoryItemKey } from '../utils'

defineOptions({
  inheritAttrs: false,
})

const props = withDefaults(defineProps<{
  messages: ChatHistoryItem[]
  streamingMessage?: StreamingAssistantMessage
  sending?: boolean
  /** Carries a message that the owner sends from the composer into its bubble. */
  sendFlight?: ChatSendFlight
  assistantLabel?: string
  userLabel?: string
  errorLabel?: string
  retryLabel?: string
  /** Space that a floating composer covers at the end of the scroll viewport. */
  tailInset?: number
  /** Space that floating controls cover at the start of the scroll viewport. The first message rests below it. */
  headInset?: number
  variant?: 'desktop' | 'mobile'
  /**
   * How the bubbles paint their backgrounds. `opaque` is for hosts with
   * nothing behind the history, such as a transparent window over the
   * desktop, where translucent bubbles take the contrast of whatever is under
   * them.
   */
  surface?: 'translucent' | 'opaque'
  /**
   * When the scrollbar shows: while scrolling, or also while the pointer is
   * over the history. A host that passes clicks through the empty history
   * uses `hover`, so a scrollbar the wheel cannot reveal still appears.
   */
  scrollbar?: 'scroll' | 'hover'
  /** Space in pixels between the scrollbar and the edge it sits on. The messages keep the full width of the history. */
  scrollbarInset?: number
  /**
   * `true` when the host shows the history as a feed that nobody scrolls or
   * reads by hand. The history then returns to the newest message, because
   * nobody can scroll it back.
   */
  passive?: boolean
  /** Starts the messages of the user at the left edge too. A host sets it when the history is too narrow for two sides. */
  alignUserStart?: boolean
  /**
   * Index of the first message that the history shows. The messages before
   * it fade out and become hidden, but keep their place, so the layout and
   * the scroll position never move. A hidden message takes no pointer. A
   * smaller value shows the messages again. The danmaku chat window uses it
   * to hide read messages.
   */
  expiredBefore?: number
  toolCallRenderers?: ChatToolCallRendererRegistry
  /** Widgets for tool results. Each assistant message passes them to its tool call groups. */
  toolCallWidgets?: ChatToolCallWidgetRegistry
  /** What an app shows under a group of tool calls. Each assistant message passes it on. */
  toolCallAddon?: Component
  /** Conversation id of the shown messages, forwarded to tool card generation. */
  sessionId?: string
  /**
   * `true` shows the messages without the actions that change the conversation: reply, retry, delete, and the rerun of
   * a tool call. Copy stays. An archived conversation is read-only until the user restores it.
   */
  readonly?: boolean
}>(), {
  sending: false,
  tailInset: 0,
  headInset: 0,
  variant: 'desktop',
  surface: 'translucent',
  scrollbar: 'scroll',
  scrollbarInset: 0,
  passive: false,
  expiredBefore: 0,
  toolCallRenderers: () => ({}),
  toolCallWidgets: () => ({}),
  readonly: false,
})

const emit = defineEmits<{
  (e: 'copyMessage', payload: { message: ChatHistoryItem, index: number, key: string | number }): void
  (e: 'deleteMessage', payload: { message: ChatHistoryItem, index: number, key: string | number }): void
  (e: 'replyMessage', payload: ChatHistoryReplyPayload): void
  (e: 'retryMessage', payload: { message: ChatHistoryItem, index: number, key: string | number }): void
  (e: 'replayMessage', payload: { message: ChatHistoryItem, index: number, key: string | number }): void
  (e: 'toolCallRerun', payload: ChatToolCallRerunEvent): void
}>()

// The cards of the usable recipes draw their parts in the chat.
useRecipeCardRegistrations()

/** Keeps about two mobile viewports ready so fast flicks do not expose an unmounted gap. */
const CHAT_HISTORY_OVERSCAN = 600

const scrollContainerRef = useTemplateRef<InstanceType<typeof ChatHistoryScrollContainer>>('scroll-container')
const chatHistoryRef = computed<HTMLElement | null>(() => scrollContainerRef.value?.viewport ?? null)
const chatHistoryAreaRef = computed<HTMLElement | null>(() => scrollContainerRef.value?.area ?? null)
const virtualizerRef = useTemplateRef<VirtualizerHandle>('virtualizer')
const tailInset = computed(() => props.tailInset)
const { scrollToTail, cancelScrollToTail } = useVirtualizerScroll({
  container: chatHistoryRef,
  virtualizer: virtualizerRef,
})

const { t } = useI18n()
const now = useNow({ scheduler: cb => useIntervalFn(cb, 60_000) })
const labels = computed(() => ({
  assistant: props.assistantLabel ?? t('stage.chat.message.character-name.airi'),
  user: props.userLabel ?? t('stage.chat.message.character-name.you'),
  error: props.errorLabel ?? t('stage.chat.message.character-name.core-system'),
  retry: props.retryLabel ?? t('stage.chat.actions.retry'),
}))

const streaming = computed<StreamingAssistantMessage>(() => props.streamingMessage ?? { role: 'assistant', content: '', slices: [], tool_results: [] })
const showStreamingPlaceholder = computed(() => (streaming.value.slices?.length ?? 0) === 0 && !streaming.value.content)
function shouldShowPlaceholder(message: ChatHistoryItem) {
  return !!streaming.value.id && message.id === streaming.value.id
}
// The reply that streams now, until the chat stores it.
const streamingReply = computed(() => {
  const streamId = streaming.value.id
  return props.sending && streamId && !props.messages.some(message => message.role === 'assistant' && message.id === streamId)
    ? streaming.value
    : undefined
})
// A message that the owner sent shows at once, with the id that the chat stores it with, so the history makes room in
// the frame of the send, and the stored message takes over the same row.
const sentMessages = computed<ChatHistoryItem[]>(() => (props.sendFlight?.messages.value ?? [])
  .filter(sent => !props.messages.findLast(message => message.id === sent.id))
  .map(sent => ({ id: sent.id, role: 'user', content: sent.text, replyToMessageId: sent.replyToMessageId, createdAt: sent.sentAt })))
watch(() => props.messages, (messages) => {
  for (const sent of props.sendFlight?.messages.value ?? []) {
    if (messages.findLast(message => message.id === sent.id))
      props.sendFlight?.settle(sent.id)
  }
})
// The chat stores a sent message after the reply that streamed when it was sent, and before the reply that it starts.
const replyBeforeSent = new Map<string, string | undefined>()
watch(() => props.sendFlight?.messages.value, (sent = []) => {
  for (const message of sent) {
    if (!replyBeforeSent.has(message.id))
      replyBeforeSent.set(message.id, streamingReply.value?.id)
  }
  for (const id of replyBeforeSent.keys()) {
    if (!sent.some(message => message.id === id))
      replyBeforeSent.delete(id)
  }
}, { flush: 'sync', immediate: true })
// A sent message that shows before the chat stores it is not in the chat yet, so nobody replies to it or deletes it.
function isSentMessage(message: ChatHistoryItem) {
  return sentMessages.value.includes(message)
}
function canReplyToMessage(message: ChatHistoryItem) {
  if (props.readonly || !message.id || isSentMessage(message))
    return false

  if (message.role !== 'assistant' && message.role !== 'user')
    return false

  // A notice is not a message from either side, so nobody replies to it.
  if (message.role === 'user' && message.notice)
    return false

  if (message.role === 'assistant' && shouldShowPlaceholder(message) && showStreamingPlaceholder.value)
    return false

  return getChatHistoryItemCopyText(message).trim().length > 0
}
const renderMessages = computed<ChatHistoryItem[]>(() => {
  const reply = streamingReply.value
  const sent = sentMessages.value
  if (!reply)
    return sent.length > 0 ? [...props.messages, ...sent] : props.messages
  const sentAfterReply = sent.filter(message => message.id && replyBeforeSent.get(message.id) === reply.id)
  return [...props.messages, ...sent.filter(message => !sentAfterReply.includes(message)), reply, ...sentAfterReply]
})
const messagesById = computed(() => new Map(
  renderMessages.value.flatMap(message => message.id ? [[message.id, message] as const] : []),
))
const renderMessageCount = computed(() => renderMessages.value.length)
const timeSeparators = computed(() => {
  let previousTimestamp: number | undefined
  return renderMessages.value.map((message) => {
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'error')
      return undefined
    const timestamp = message.createdAt
    if (timestamp == null || !Number.isFinite(timestamp) || Number.isNaN(new Date(timestamp).getTime()))
      return undefined
    const show = previousTimestamp == null || timestamp - previousTimestamp >= 5 * 60 * 1000
    previousTimestamp = timestamp
    return show ? timestamp : undefined
  })
})
const topFadeRatio = computed(() => props.variant === 'mobile' ? 0.2 : 0)

const { itemProps, renderedItems } = useVirtualizerBottomAlignment({
  container: chatHistoryRef,
  itemCount: renderMessageCount,
  virtualizer: virtualizerRef,
})

useChatHistoryScroll({
  container: chatHistoryRef,
  scrollArea: chatHistoryAreaRef,
  items: renderedItems,
  messages: renderMessages,
  getKey: getChatHistoryItemKey,
  isOwn: message => message.role === 'user' && !message.notice,
  scrollToTail,
  cancelScrollToTail,
  tailInset,
  passive: computed(() => props.passive),
  hiddenBefore: computed(() => props.expiredBefore),
  sendFlight: computed(() => props.sendFlight),
})
useChatHistoryTopFade({
  container: chatHistoryRef,
  fadeRatio: topFadeRatio,
  fadePixels: computed(() => props.headInset),
})

function emitCopyMessage(message: ChatHistoryItem, index: number) {
  emit('copyMessage', {
    message,
    index,
    key: getChatHistoryItemKey(message, index),
  })
}

function emitDeleteMessage(message: ChatHistoryItem, index: number) {
  emit('deleteMessage', {
    message,
    index,
    key: getChatHistoryItemKey(message, index),
  })
}

function retryStateAt(index: number) {
  const source = retrySource(props.messages, index)
  if (source === 'desktop-action')
    return source
  if (!props.readonly && typeof source === 'number')
    return props.sending ? 'busy' : 'available'
}

function emitRetryMessage(message: ChatHistoryItem, index: number) {
  emit('retryMessage', {
    message,
    index,
    key: getChatHistoryItemKey(message, index),
  })
}

function emitReplayMessage(message: ChatHistoryItem, index: number) {
  emit('replayMessage', {
    message,
    index,
    key: getChatHistoryItemKey(message, index),
  })
}

function emitReplyMessage(message: ChatHistoryItem) {
  if (!canReplyToMessage(message))
    return

  emit('replyMessage', {
    message,
    label: message.role === 'assistant' ? labels.value.assistant : labels.value.user,
  })
}

function getReplyTarget(message: ChatHistoryItem): ChatHistoryReplyPayload | undefined {
  if (!message.replyToMessageId)
    return undefined

  const target = messagesById.value.get(message.replyToMessageId)
  if (!target || (target.role !== 'assistant' && target.role !== 'user'))
    return undefined

  return {
    label: target.role === 'assistant' ? labels.value.assistant : labels.value.user,
    message: target,
  }
}

/**
 * Triggering workflow: ChatAssistantItem `toolCallRerun` -> emitToolCallRerun
 * -> the parent runtime's tool rerun handler, with this message location.
 */
function emitToolCallRerun(
  message: ChatHistoryItem,
  index: number,
  payload: ToolCallRerunRequest,
) {
  emit('toolCallRerun', {
    message,
    index,
    key: getChatHistoryItemKey(message, index),
    ...payload,
  })
}
</script>

<template>
  <ChatHistoryScrollContainer
    ref="scroll-container"
    v-bind="$attrs"
    :variant="variant"
    :scrollbar="scrollbar"
    :scrollbar-inset="scrollbarInset"
  >
    <Virtualizer
      ref="virtualizer"
      :data="renderMessages"
      :buffer-size="CHAT_HISTORY_OVERSCAN"
      :item-props="itemProps"
      :scroll-ref="chatHistoryRef ?? undefined"
    >
      <template #default="{ item: message, index }">
        <!-- The space belongs to the first row, so the virtualizer measures it with the row. -->
        <div
          :key="getChatHistoryItemKey(message, index)"
          :style="index === 0 && headInset > 0 ? { paddingTop: `${headInset}px` } : undefined"
        >
          <!-- An expired message takes its time label with it, so no label floats in an empty feed. -->
          <ChatHistoryTimeSeparator
            v-if="timeSeparators[index] != null"
            :timestamp="timeSeparators[index]!"
            :now="now.getTime()"
            :class="['transition-[opacity,visibility] duration-200 ease-out motion-reduce:transition-none', index < expiredBefore ? 'invisible opacity-0' : '']"
          />
          <!-- Audio end-to-end tests read rendered messages through data-chat-message-role. -->
          <ChatHistoryMessageFrame
            :key="getChatHistoryItemKey(message, index)"
            :data-chat-message-role="message.role"
            :data-chat-message-id="message.id"
            :variant="variant"
            :scroll-container="chatHistoryRef"
            :reply-enabled="canReplyToMessage(message)"
            :expired="index < expiredBefore"
            @reply="emitReplyMessage(message)"
          >
            <ChatErrorItem
              v-if="message.role === 'error'"
              :message="message"
              :label="labels.error"
              :retry-label="labels.retry"
              :retry-state="retryStateAt(index)"
              :can-delete="!readonly"
              :show-placeholder="sending && index === renderMessages.length - 1"
              :variant="variant"
              :surface="surface"
              @copy="emitCopyMessage(message, index)"
              @retry="emitRetryMessage(message, index)"
              @delete="emitDeleteMessage(message, index)"
            />
            <ChatAssistantItem
              v-else-if="message.role === 'assistant'"
              :message="message"
              :label="labels.assistant"
              :reply-target="getReplyTarget(message)"
              :can-reply="canReplyToMessage(message)"
              :show-placeholder="shouldShowPlaceholder(message) && showStreamingPlaceholder"
              :streaming="shouldShowPlaceholder(message)"
              :variant="variant"
              :surface="surface"
              :tool-call-renderers="toolCallRenderers"
              :tool-call-widgets="toolCallWidgets"
              :tool-call-addon="toolCallAddon"
              :session-id="sessionId"
              :can-delete="!readonly"
              :can-rerun="!readonly"
              @copy="emitCopyMessage(message, index)"
              @delete="emitDeleteMessage(message, index)"
              @reply="emitReplyMessage(message)"
              @replay="emitReplayMessage(message, index)"
              @tool-call-rerun="emitToolCallRerun(message, index, $event)"
            />
            <ChatNoticeItem
              v-else-if="message.role === 'user' && message.notice"
              :message="message"
              :surface="surface"
            />
            <ChatUserItem
              v-else-if="message.role === 'user'"
              :message="message"
              :label="labels.user"
              :reply-target="getReplyTarget(message)"
              :can-reply="canReplyToMessage(message)"
              :can-delete="!readonly && !isSentMessage(message)"
              :variant="variant"
              :surface="surface"
              :align-start="alignUserStart"
              @copy="emitCopyMessage(message, index)"
              @delete="emitDeleteMessage(message, index)"
              @reply="emitReplyMessage(message)"
            />
          </ChatHistoryMessageFrame>
        </div>
      </template>
    </Virtualizer>
  </ChatHistoryScrollContainer>
  <!-- The image viewer of the chat. The image card of every bubble opens it. -->
  <JournalPreviewModal />
</template>
