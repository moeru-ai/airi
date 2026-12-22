<script setup lang="ts">
import type { ChatToolCallRendererRegistry, ChatToolCallWidgetRegistry } from '@proj-airi/stage-ui/components'
import type { ChatHistoryReplyPayload, ChatImageAttachment } from '@proj-airi/stage-ui/components/scenarios/chat'
import type { ChatSubmitPayload } from '@proj-airi/stage-ui/stores/chat'
import type { ChatToolCallRerunEvent } from '@proj-airi/stage-ui/stores/tool-call-rerun'
import type { ChatHistoryItem } from '@proj-airi/stage-ui/types/chat'

import type { ChatDraftHandover } from '../../shared/eventa'

import { useHostEventaInvoke } from '@proj-airi/stage-host-context'
import { useChatInterruption } from '@proj-airi/stage-layouts/composables/use-chat-interruption'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { ChatBackgroundTasks, ChatHistory } from '@proj-airi/stage-ui/components'
import { ChatArchivedSessionCallout, ChatCommandMenu, ChatComposerImages, ChatComposerItemRow, chatOwnerSendKey, ChatProviderSetupCallout, ChatReplyPreview, ChatSendButton, getChatHistoryItemCopyText, useChatComposer, useChatImages, VoiceInputButton } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useBackgroundStore } from '@proj-airi/stage-ui/stores/background'
import { useCharacterStore, useWindowCharacterStore } from '@proj-airi/stage-ui/stores/character'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useChatStreamStore } from '@proj-airi/stage-ui/stores/chat/stream-store'
import { useJournalPreviewStore } from '@proj-airi/stage-ui/stores/journal-preview'
import { Alert, BasicTextarea, GhostButton, TransitionVertical } from '@proj-airi/ui'
import { until } from '@vueuse/core'
import { nanoid } from 'nanoid/non-secure'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onMounted, provide, ref, shallowRef, toRaw, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import JournalToolCallBlock from './chat-tool-renderers/journal-tool-call-block.vue'
import ChatViewportLayout from './chat-viewport-layout.vue'

import { electronOpenSettings } from '../../shared/eventa'
import { useHearingInputChannel } from '../composables/use-hearing-input-channel'
import { useHostAuth } from '../host-context/auth'
import { useToolSelectionStore, widgetToolReferences } from '../stores/tools'
import { WEATHER_TOOL_NAME } from '../stores/tools/builtin/weather'
import { weatherToolCallWidget } from './chat-tool-renderers/weather-tool-call-widget'

const props = withDefaults(defineProps<{
  /**
   * `true` in the transparent floating chat window, which draws nothing
   * behind the chat. Bubbles, the composer and the welcome card then paint
   * solid backgrounds that keep their contrast over any desktop, and the
   * history scrollbar shows on hover, because the wheel over the empty
   * history reaches the app below instead.
   */
  floating?: boolean
  /**
   * `true` adds a tab at the bottom edge that folds the composer away, so
   * the history reaches the bottom. The folded composer stays mounted, so an
   * unsent draft, its attachments and its reply target survive.
   */
  composerFoldable?: boolean
  /**
   * `true` when nobody scrolls or reads the history by hand, such as a feed
   * that passes every click through. The history then returns to the
   * newest message.
   */
  passive?: boolean
  /**
   * Index of the first message that the history shows. The host hides the
   * messages before it in place, such as read messages in the danmaku feed.
   * Hidden messages stay in the session.
   */
  expiredBefore?: number
}>(), {
  floating: false,
  composerFoldable: false,
  passive: false,
  expiredBefore: 0,
})

/** Whether a foldable composer is folded away. */
const composerFolded = defineModel<boolean>('composerFolded', { default: false })
const viewportLayout = useTemplateRef<InstanceType<typeof ChatViewportLayout>>('viewport-layout')

const messageComposer = useTemplateRef<HTMLDivElement>('message-composer')
const voiceStatus = useTemplateRef<HTMLDivElement>('voice-status')
const voiceAttachment = useTemplateRef<HTMLDivElement>('voice-attachment')
const voiceButton = useTemplateRef<InstanceType<typeof VoiceInputButton>>('voice-button')
/** A recorded voice message waits for the send button. It can be sent without text. */
const voicePending = shallowRef(false)
/** A recording is open. Dictation writes into the text, so the text stays read-only and send waits until it closes. */
const voiceActive = shallowRef(false)
const lastEnterTime = ref(0)
// Each request captures this selection. Spoken turns read the same store.
const toolSelection = useToolSelectionStore()
const { requestTools } = storeToRefs(toolSelection)

const chatStore = useChatStore()
const chatSession = useChatSessionStore()
const chatStream = useChatStreamStore()
const backgroundStore = useBackgroundStore()
const journalPreviewStore = useJournalPreviewStore()
const windowCharacterStore = useWindowCharacterStore()

const { activeSessionId, messages } = storeToRefs(chatSession)
const { streamingMessage } = storeToRefs(chatStream)
const { activeTurns, backgroundTasks } = storeToRefs(chatStore)
const { windowCharacter, windowCharacterId } = storeToRefs(windowCharacterStore)
const { activeChatReady: chatReady, activeChatArchived: chatArchived } = storeToRefs(chatStore)
const openSettings = useHostEventaInvoke(electronOpenSettings)
const { startLogin } = useHostAuth()

/** Sends a message of the owner with the tools of this chat. The composer and the actions of a reply use it. */
function sendToChat(payload: ChatSubmitPayload) {
  return chatStore.submit({ ...payload, tools: requestTools.value })
}
provide(chatOwnerSendKey, sendToChat)

const composer = useChatComposer<ChatImageAttachment>({
  activeSessionId,
  send: submission => sendToChat({
    messageId: submission.messageId,
    sessionId: submission.sessionId,
    text: submission.text,
    recipeId: submission.recipeId,
    replyToMessageId: submission.replyToMessageId,
    attachments: submission.attachments.map(attachment => ({
      type: attachment.type,
      data: attachment.data,
      mimeType: attachment.mimeType,
    })),
  }),
  isErrorHandled: chatStore.isSendErrorHandled,
})
const {
  attachments,
  clearReplyForMessage,
  draft: messageInput,
  isComposing,
  replyTarget,
  selectReply,
  sendError,
} = composer
const { accept: imageAccept, addFiles: handleFilePaste, selectFiles: handleFileSelect, error: imageError, reading: readingImages, images: composerImages, remove: removeImage } = useChatImages(composer, () => activeSessionId.value)
useHearingInputChannel(messageInput)
const commandMenu = useTemplateRef<InstanceType<typeof ChatCommandMenu>>('command-menu')
const { t } = useI18n()
const { openImagePreview } = journalPreviewStore
const DOUBLE_ENTER_INTERVAL_MS = 300
const TRAILING_NEWLINES_REGEX = /[\r\n]+$/
type SendMode = 'enter' | 'ctrl-enter' | 'double-enter'
const sendMode = useProfileSetting<SendMode>(defineProfileSetting('chat', 'send-mode', { syncGroup: 'preferences' }), 'enter')
const toolCallRenderers = {
  image_journal: JournalToolCallBlock,
  text_journal: JournalToolCallBlock,
} satisfies ChatToolCallRendererRegistry
const toolCallWidgets = {
  [WEATHER_TOOL_NAME]: weatherToolCallWidget,
} satisfies ChatToolCallWidgetRegistry
const latestImageEntries = computed(() => {
  if (!windowCharacterId.value)
    return []
  return backgroundStore.getCharacterJournalEntries(windowCharacterId.value).slice(0, 3)
})

const hasSubmission = computed(() => !!messageInput.value.trim() || attachments.value.length > 0)
const { showStopAction, stopActiveResponse, submitInterruptingResponse } = useChatInterruption({
  sessionId: activeSessionId,
  generating: computed(() => activeTurns.value.some(turn => turn.sessionId === activeSessionId.value)),
  hasSubmission,
  submit: async (hooks) => {
    await composer.submit({
      beforeSend: hooks && (submission => hooks.beforeSend(submission.sessionId)),
      afterSendStarted: hooks && (submission => hooks.afterSendStarted(submission.sessionId)),
    })
  },
})

async function handleSend() {
  // A code word that several recipes share waits for a pick, so the message names the recipe that the owner chose.
  if (commandMenu.value?.holdSend())
    return

  // The draft stays in the composer while the setup callout or the archived callout is shown.
  if (voiceActive.value || readingImages.value.length || !chatReady.value || chatArchived.value)
    return

  // A waiting voice message takes the composer text into the same user message.
  const voice = await voiceButton.value?.sendPending(messageInput.value, composer.command.value?.recipeId)
  if (voice === 'sent')
    messageInput.value = ''
  // A failed send keeps the text for a retry. A send that still runs, for example after a double Enter, clears it itself.
  if (voice && voice !== 'none')
    return

  await submitInterruptingResponse()
}

function sendFromKeyboard() {
  messageInput.value = messageInput.value.replace(TRAILING_NEWLINES_REGEX, '')
  void handleSend()
}

const fileInput = ref<HTMLInputElement | null>(null)

function handleManualAttach() {
  fileInput.value?.click()
}

function handleMessageInputKeydown(event: KeyboardEvent) {
  if (isComposing.value || event.key !== 'Enter')
    return

  const hasControl = event.ctrlKey || event.metaKey
  const hasShift = event.shiftKey

  switch (sendMode.value) {
    case 'enter':
      if (!hasShift && !hasControl) {
        event.preventDefault()
        sendFromKeyboard()
      }
      return
    case 'ctrl-enter':
      if (hasControl) {
        event.preventDefault()
        sendFromKeyboard()
      }
      return
    case 'double-enter':
      if (!hasShift && !hasControl) {
        const now = Date.now()
        if (now - lastEnterTime.value < DOUBLE_ENTER_INTERVAL_MS) {
          event.preventDefault()
          sendFromKeyboard()
          lastEnterTime.value = 0
        }
        else {
          lastEnterTime.value = now
        }
      }
  }
}

watch(sendMode, () => {
  lastEnterTime.value = 0
})

const historyMessages = computed(() => messages.value)
const assistantLabel = computed(() => windowCharacter.value?.name?.trim() || undefined)
const isActiveSessionSending = computed(() => activeTurns.value.some(turn => turn.sessionId === activeSessionId.value))
const visibleStreamingMessage = streamingMessage

const character = useCharacterStore()

async function handleReplayMessage(payload: { message: ChatHistoryItem }) {
  const text = getChatHistoryItemCopyText(payload.message)
  if (text)
    await character.replaySpeech(text)
}

async function handleDeleteMessage(payload: { message: ChatHistoryItem, index: number }) {
  const { index, message } = payload
  await chatStore.deleteMessage({
    sessionId: chatSession.activeSessionId,
    index,
  })
  clearReplyForMessage(message)
}

async function handleReplyMessage(payload: ChatHistoryReplyPayload) {
  selectReply(payload)
  // A reply needs the composer, so a folded one opens.
  composerFolded.value = false
  await nextTick()
  messageComposer.value?.querySelector('textarea')?.focus()
}

async function handleCancelReply() {
  composer.clearReply()
  await nextTick()
  messageComposer.value?.querySelector('textarea')?.focus()
}

onMounted(() => {
  backgroundStore.initializeStore()
})

async function handleRetryMessage(index: number) {
  await chatStore.retry({
    sessionId: chatSession.activeSessionId,
    index,
    tools: widgetToolReferences,
  })
}

/**
 * Triggering workflow: {@link ChatHistory} `toolCallRerun` -> handleToolCallRerun
 * -> chatStore.rerunToolCall for the selected invocation in this message.
 */
async function handleToolCallRerun(payload: ChatToolCallRerunEvent) {
  await chatStore.rerunToolCall({
    sessionId: chatSession.activeSessionId,
    messageId: payload.message.id,
    index: payload.index,
    toolCallId: payload.toolCallId,
    invocationId: payload.invocationId,
    toolName: payload.toolName,
    args: payload.args,
    tools: [],
  })
}

function fileFromBase64(attachment: ChatDraftHandover['attachments'][number]) {
  const bytes = Uint8Array.from(atob(attachment.data), character => character.charCodeAt(0))
  return new File([bytes], attachment.name, { type: attachment.mimeType })
}

/**
 * Captures the conversation and the unsent composer content for a chat mode
 * switch, which closes this window. An image that is still being read joins
 * the content before it is captured. Returns `undefined` when this window
 * shows no conversation.
 */
async function snapshotDraft(): Promise<ChatDraftHandover | undefined> {
  await until(readingImages).toMatch(ids => !ids.length)
  if (!activeSessionId.value)
    return undefined

  const reply = replyTarget.value
  const picked = composer.command.value
  return {
    sessionId: activeSessionId.value,
    text: messageInput.value,
    ...(picked ? { command: { ...picked } } : {}),
    // The history hands out reactive message proxies, which cannot cross IPC.
    replyTarget: reply && { label: reply.label, message: structuredClone(toRaw(reply.message)) },
    attachments: attachments.value.map(attachment => ({
      data: attachment.data,
      mimeType: attachment.mimeType,
      name: attachment.file.name,
    })),
  }
}

/**
 * Opens the conversation of another chat window and puts its content back
 * into the composer. Returns whether it did.
 *
 * A new window receives the synchronized session state after it mounts, so
 * this waits until the window has selected a conversation. The window starts
 * on the conversation saved for the character, which is not always the one the
 * draft came from. A window that selects nothing in time does not restore, and
 * the mode switch keeps the window that still holds the content.
 */
async function restoreDraft(draft: ChatDraftHandover): Promise<boolean> {
  await until(activeSessionId).toMatch(Boolean, { timeout: 5000 })
  if (!activeSessionId.value)
    return false
  if (activeSessionId.value !== draft.sessionId)
    await chatSession.setActiveSession(draft.sessionId)
  if (activeSessionId.value !== draft.sessionId)
    return false
  if (!draft.text && draft.attachments.length === 0 && !draft.replyTarget)
    return true

  // The carried content must stay in sight, so a folded composer opens.
  composerFolded.value = false
  messageInput.value = draft.text
  // The pick names its recipe for the text that it wrote, so it comes with the text.
  composer.command.value = draft.command
  if (draft.replyTarget)
    selectReply(draft.replyTarget)
  composer.addAttachments(...draft.attachments.map(attachment => ({
    type: 'image' as const,
    data: attachment.data,
    mimeType: attachment.mimeType,
    file: fileFromBase64(attachment),
    previewId: nanoid(),
  })))
  return true
}

defineExpose({
  restoreDraft,
  snapshotDraft,
  /** The layer that holds the history, without the composer. */
  historyLayer: computed(() => viewportLayout.value?.historyLayer ?? null),
})
</script>

<template>
  <ChatViewportLayout
    ref="viewport-layout"
    :composer-at-edge="props.composerFoldable"
  >
    <template #history="{ tailInset }">
      <!--
        The welcome card centers in the space above the composer, which covers
        the bottom of the history. The container query below drops the icon,
        then the description, when that space is too short for them.
      -->
      <div
        v-if="!historyMessages.some(message => message.role !== 'system') && !isActiveSessionSending"
        :class="['chat-empty-state pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center overflow-hidden px-6']"
        :style="{ bottom: `calc(${tailInset}px + 1rem)` }"
      >
        <div
          :class="[
            'flex flex-col items-center gap-3 text-center',
            props.floating ? 'rounded-2xl bg-white px-6 py-6 shadow-md dark:bg-neutral-900' : '',
          ]"
        >
          <div :class="['chat-empty-state-icon size-14 flex items-center justify-center rounded-2xl', 'bg-primary-100/60 text-primary-500 dark:bg-primary-900/30']">
            <span :class="['i-solar:chat-line-bold-duotone', 'size-7']" />
          </div>
          <span :class="['font-cute text-xl', 'text-neutral-700 dark:text-neutral-200']">{{ assistantLabel || 'AIRI' }}</span>
          <p :class="['chat-empty-state-description text-sm', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('stage.chat.images.empty') }}
          </p>
        </div>
      </div>
      <ChatHistory
        :messages="historyMessages"
        :session-id="activeSessionId"
        :assistant-label="assistantLabel"
        :sending="isActiveSessionSending"
        :streaming-message="visibleStreamingMessage"
        :tail-inset="tailInset"
        :tool-call-renderers="toolCallRenderers"
        :tool-call-widgets="toolCallWidgets"
        :surface="props.floating ? 'opaque' : 'translucent'"
        :scrollbar="props.floating ? 'hover' : 'scroll'"
        :passive="props.passive"
        :expired-before="props.expiredBefore"
        :readonly="chatArchived"
        @replay-message="handleReplayMessage"
        @delete-message="handleDeleteMessage"
        @reply-message="handleReplyMessage"
        @retry-message="handleRetryMessage($event.index)"
        @tool-call-rerun="handleToolCallRerun"
      />
    </template>

    <template #composer>
      <!-- The tab rides on the composer's top edge, and drops to the bottom edge with a fold. -->
      <button
        v-if="props.composerFoldable"
        :title="composerFolded ? t('tamagotchi.stage.chat-window.composer.show') : t('tamagotchi.stage.chat-window.composer.hide')"
        :aria-label="composerFolded ? t('tamagotchi.stage.chat-window.composer.show') : t('tamagotchi.stage.chat-window.composer.hide')"
        :aria-expanded="!composerFolded"
        :class="[
          'mx-auto h-5 w-10 flex items-center justify-center rounded-t-full border border-b-0 outline-none transition-colors',
          'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-300',
          'border-neutral-200 bg-white text-neutral-400 hover:text-primary-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-500 dark:hover:text-primary-400',
        ]"
        @click="composerFolded = !composerFolded"
      >
        <div :class="[composerFolded ? 'i-solar:alt-arrow-up-linear' : 'i-solar:alt-arrow-down-linear', 'size-4']" />
      </button>
      <ChatProviderSetupCallout
        v-if="!chatReady"
        :class="['mx-2 mb-1']"
        @configure="openSettings({ route: '/settings/providers' })"
        @sign-in="startLogin()"
      />
      <ChatArchivedSessionCallout v-else-if="chatArchived" :class="['mx-2 mb-1']" />
      <div
        ref="message-composer"
        :class="[
          'min-h-0 max-h-full flex flex-col gap-1 overflow-hidden rounded-2xl',
          // A foldable composer leaves the bottom edge to its folded tab.
          props.composerFoldable ? 'chat-composer-foldable mb-4' : '',
          props.composerFoldable && composerFolded ? 'chat-composer-folded' : '',
          // The composer layer clips overflow, which would cut a ring or a
          // shadow; a border stays inside the box.
          props.floating
            ? 'border border-neutral-200 bg-white p-2 dark:border-neutral-800 dark:bg-neutral-900'
            : [
              'bg-neutral-100/70 p-2 backdrop-blur-xl dark:bg-neutral-900/65',
              'transition-colors duration-200 ease-out focus-within:bg-neutral-100 dark:focus-within:bg-neutral-900 motion-reduce:transition-none',
            ],
        ]"
      >
        <div
          data-testid="chat-composer-previews"
          :class="[
            'min-h-0 overflow-y-auto scrollbar-none',
          ]"
        >
          <ChatBackgroundTasks :tasks="backgroundTasks" @stop="task => chatStore.stopBackgroundTask(task.sessionId)" @dismiss="task => chatStore.dismissBackgroundTask(task.sessionId)" />
          <div ref="voice-attachment" :class="['px-2']" />
          <!-- Journal Preview Chips -->
          <ChatComposerItemRow v-slot="{ item: entry }" :items="latestImageEntries" :item-key="entry => entry.id" :class="['px-2 py-1']">
            <div
              :class="[
                'group relative h-14 w-14 cursor-pointer of-hidden rounded-lg',
                'border border-primary-200/30 transition-all hover:border-primary-500',
                'dark:border-primary-800/30 dark:hover:border-primary-400',
              ]"
              @click="openImagePreview(entry)"
            >
              <img :src="entry.url || ''" :class="['h-full w-full object-cover']">
              <div :class="['absolute inset-0 flex items-end p-1', 'bg-gradient-to-t from-black/60 to-transparent']">
                <span :class="['truncate text-[8px] font-medium', 'text-white']">{{ entry.title }}</span>
              </div>

              <!-- Save Button (Top Right, Hover Only) -->
              <button
                :class="[
                  'absolute right-1 top-1 z-10 p-1 rounded-md bg-black/40 text-white backdrop-blur-sm',
                  'opacity-0 transition-opacity group-hover:opacity-100 hover:bg-black/60',
                ]"
                :title="t('stage.journal-preview.save')"
                @click.stop="journalPreviewStore.downloadImage(entry.url || '', entry.title)"
              >
                <div :class="['i-solar:download-minimalistic-bold-duotone text-[10px]']" />
              </button>
            </div>
          </ChatComposerItemRow>
          <ChatComposerImages :images="composerImages" @remove="removeImage" />
        </div>
        <div :class="['w-full shrink-0 overflow-hidden bg-transparent']">
          <TransitionVertical>
            <p v-if="imageError" role="alert" :class="['m-0 px-2 pb-1 text-sm text-red-600 dark:text-red-400']">
              {{ imageError }}
            </p>
          </TransitionVertical>
          <TransitionVertical>
            <div v-if="sendError" :class="['pb-1']">
              <Alert tone="danger" live="assertive">
                {{ t('stage.chat.composer.send-failed', { error: sendError }) }}
              </Alert>
            </div>
          </TransitionVertical>
          <ChatReplyPreview
            :target="replyTarget"
            @cancel="handleCancelReply"
          />
          <!-- The open `/` menu takes its keys first, so Enter picks a row instead of sending. -->
          <ChatCommandMenu ref="command-menu" v-slot="{ attrs, keydown }" :composer="composer">
            <BasicTextarea
              v-bind="attrs"
              v-model="messageInput"
              :submit-on-enter="false"
              :readonly="voiceActive"
              :placeholder="t('stage.message')"
              :class="[
                'ph-no-capture w-full resize-none overflow-y-auto border-0 bg-transparent px-2 font-medium outline-none [scrollbar-gutter:stable]',
                'max-h-[10lh]',
                props.floating ? 'min-h-[2lh] py-2' : 'min-h-[1lh] py-1',
                'text-neutral-700 placeholder:text-neutral-400 dark:text-neutral-200 dark:placeholder:text-neutral-500',
                'transition-colors duration-200 ease-out motion-reduce:transition-none',
              ]"
              @compositionstart="isComposing = true"
              @compositionend="isComposing = false"
              @keydown="(event: KeyboardEvent) => keydown(event) || handleMessageInputKeydown(event)"
              @paste-file="handleFilePaste"
            />
          </ChatCommandMenu>
        </div>
        <div data-testid="chat-composer-actions" :class="['flex shrink-0 items-center gap-1 pt-1']">
          <GhostButton
            size="unset"
            :class="['size-9', 'transition-colors duration-200 motion-reduce:transition-none']"
            :title="t('stage.chat.images.attach')"
            :aria-label="t('stage.chat.images.attach')"
            @click="handleManualAttach"
          >
            <span :class="['i-solar:paperclip-bold-duotone', 'h-5 w-5']" />
          </GhostButton>

          <!-- The voice control shows its recording status here, so the composer keeps its height. -->
          <div ref="voice-status" :class="['min-w-0 flex flex-1 items-center px-1']" />
          <div :class="['flex shrink-0 items-center gap-1']">
            <VoiceInputButton
              ref="voice-button"
              v-model="messageInput"
              :status-element="voiceStatus"
              :attachment-element="voiceAttachment"
              :session-id="activeSessionId"
              :reply-to-message-id="replyTarget?.message.id"
              :tools="requestTools"
              @recording-change="voiceActive = $event"
              @pending-change="voicePending = $event"
              @sent="composer.markSentElsewhere()"
              @submit="handleSend"
              @configure="route => openSettings({ route })"
            />
            <GhostButton
              v-if="showStopAction"
              size="unset"
              :class="['size-9 rounded-full']"
              data-testid="stop-speaking-button"
              :title="t('stage.chat.actions.stop')"
              :aria-label="t('stage.chat.actions.stop')"
              @click="stopActiveResponse"
            >
              <span :class="['i-solar:stop-bold-duotone', 'h-4 w-4']" />
            </GhostButton>

            <!-- Hover or right-click the send button to choose the send key. -->
            <ChatSendButton
              v-else
              v-model:send-mode="sendMode"
              :disabled="voiceActive || !!readingImages.length || (!messageInput.trim() && !attachments.length && !voicePending) || isComposing"
              :button-class="[
                'size-9 rounded-full bg-primary-500 text-white',
                'hover:bg-primary-600 disabled:pointer-events-none disabled:bg-neutral-200 disabled:text-neutral-400 dark:disabled:bg-neutral-700 dark:disabled:text-neutral-500 motion-reduce:transition-none',
              ]"
              @send="handleSend"
            />
          </div>
          <input
            ref="fileInput"
            type="file"
            :accept="imageAccept"
            :class="['hidden']"
            multiple
            @change="handleFileSelect"
          >
        </div>
      </div>
    </template>
  </ChatViewportLayout>

  <!-- Shared Preview Modal -->
</template>

<style scoped>
/*
 * The composer folds down with the tab on top of it, and the history follows
 * its height down. A hidden composer takes no focus.
 */
.chat-composer-foldable {
  interpolate-size: allow-keywords;
  transition:
    height 250ms ease,
    padding 250ms ease,
    margin 250ms ease,
    border-width 250ms ease,
    opacity 200ms ease,
    visibility 250ms;
}

.chat-composer-folded {
  height: 0;
  padding-block: 0;
  margin-block: 0;
  border-block-width: 0;
  opacity: 0;
  visibility: hidden;
}

@media (prefers-reduced-motion: reduce) {
  .chat-composer-foldable {
    transition: none;
  }
}

.chat-empty-state {
  container-type: size;
}

/* The card needs about 11rem with the icon and 5rem with the description. */
@container (max-height: 12rem) {
  .chat-empty-state-icon {
    display: none;
  }
}

@container (max-height: 6rem) {
  .chat-empty-state-description {
    display: none;
  }
}
</style>
