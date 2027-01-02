<script setup lang="ts">
import type { ChatToolCallWidgetRegistry } from '@proj-airi/stage-ui/components'
import type { ChatHistoryReplyPayload, ChatImageAttachment } from '@proj-airi/stage-ui/components/scenarios/chat'
import type { ChatSubmitPayload } from '@proj-airi/stage-ui/stores/chat'
import type { ChatToolCallRerunEvent } from '@proj-airi/stage-ui/stores/tool-call-rerun'
import type { ChatHistoryItem } from '@proj-airi/stage-ui/types/chat'

import type { ChatDraftHandover } from '../../shared/eventa'

import { getElectronEventaContext, useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { useChatInterruption } from '@proj-airi/stage-layouts/composables/use-chat-interruption'
import { captureScreenSnapshotFile } from '@proj-airi/stage-shared'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { bundledTerminalServerName } from '@proj-airi/stage-shared/terminal-approval'
import { ChatBackgroundTasks, ChatHistory } from '@proj-airi/stage-ui/components'
import { NoCharacterState } from '@proj-airi/stage-ui/components/scenarios/characters'
import { ChatApprovalCard, ChatArchivedSessionCallout, ChatCommandMenu, ChatComposerImages, ChatComposerItemRow, ChatComposerNotices, chatOwnerSendKey, ChatProviderSetupCallout, ChatReplyPreview, ChatSendButton, ChatSendFlight, ChatTaskContextPanel, useChatComposer, useChatImages, VoiceInputButton } from '@proj-airi/stage-ui/components/scenarios/chat'
import { LIST_ROW_TRANSITION, useAnalytics, useListReorderMotion } from '@proj-airi/stage-ui/composables'
import { cardWindowsKey } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import { useLlmToolsStore } from '@proj-airi/stage-ui/stores/ai/chat-llm/tools'
import { useBackgroundStore } from '@proj-airi/stage-ui/stores/background'
import { useWindowCharacterStore } from '@proj-airi/stage-ui/stores/character'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useChatStreamStore } from '@proj-airi/stage-ui/stores/chat/stream-store'
import { useJournalPreviewStore } from '@proj-airi/stage-ui/stores/journal-preview'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { Alert, AnimatedHeight, BasicTextarea, DropdownMenu, GhostButton, MenuItem, MenuSeparator, TransitionVertical } from '@proj-airi/ui'
import { until, useAsyncState, useDocumentVisibility, useElementSize, usePreferredReducedMotion } from '@vueuse/core'
import { nanoid } from 'nanoid/non-secure'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onMounted, onScopeDispose, provide, ref, shallowRef, toRaw, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import ApprovalLane from './approval-lane.vue'
import ChatViewportLayout from './chat-viewport-layout.vue'
import ContextInspector from './context-inspector.vue'
import HostApprovalCards from './host-approval-cards.vue'

import { electronAuthStartLogin, electronChatSessionShown, electronMcpGetRuntimeStatus, electronMcpListTools, electronOpenSettings } from '../../shared/eventa'
import { COMPUTER_USE_READ_IMAGE_TOOL_NAME, COMPUTER_USE_TOOL_NAME } from '../../shared/eventa/computer-use'
import { useCardWindows } from '../composables/use-card-windows'
import { useChatHistoryTurn } from '../composables/use-chat-history-turn'
import { useHearingInputChannel } from '../composables/use-hearing-input-channel'
import { useHostApprovalChannel } from '../composables/use-host-approval-channel'
import { useSessionApproval } from '../composables/use-session-approval'
import { HostApprovals, hostApprovalsKey, toolCallIdsOf } from '../libs/host-approvals'
import { artistryToolReferences, widgetToolReferences } from '../stores/tools'
import { IMAGE_JOURNAL_TOOL_NAME } from '../stores/tools/builtin/image-journal'
import { WEATHER_TOOL_NAME } from '../stores/tools/builtin/weather'
import { matchesMcpToolId } from '../utils/mcp-tool-id'
import { computerUseReadImageToolCallWidget } from './chat-tool-renderers/computer-use-read-image-tool-call-widget'
import { computerUseToolCallWidget } from './chat-tool-renderers/computer-use/widget'
import { imageJournalToolCallWidget } from './chat-tool-renderers/image-journal-tool-call-widget'
import { weatherToolCallWidget } from './chat-tool-renderers/weather-tool-call-widget'

const props = withDefaults(defineProps<{
  /**
   * `true` in the transparent floating chat window, which draws nothing
   * behind the chat. The history scrollbar shows on hover, because the wheel
   * over the empty history reaches the app below instead. Without
   * `glassBackdrop`, bubbles, the composer and the welcome card paint solid
   * backgrounds that keep their contrast over any desktop.
   */
  floating?: boolean
  /** The fullscreen workspace keeps its chat mounted behind other surfaces. */
  chatVisible?: boolean
  /**
   * `true` when the window draws native glass behind the floating chat, such
   * as the floating panel on macOS. The chat then looks the same as in the
   * chat window.
   */
  glassBackdrop?: boolean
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
  /**
   * The side where an open dock stands over the history, such as the dock of the attached floating feed while the
   * cursor is near it. The messages slide aside to keep a lane free for it. The composer and the welcome card keep
   * their place.
   */
  dockSide?: 'left' | 'right'
  /**
   * The width in pixels of a band along the right edge of the window that resizes it, such as the outer edge of an
   * attached floating chat. The scrollbar of the history ends where the band starts. The messages keep their width.
   */
  rightResizeBand?: number
  /** Space in pixels that floating controls cover at the top. The messages pass under them. */
  headInset?: number
  /** The width in pixels that the area ends with, while its width moves. The messages have the layout for it already. */
  settledWidth?: number
}>(), {
  floating: false,
  chatVisible: true,
  glassBackdrop: false,
  composerFoldable: false,
  passive: false,
  expiredBefore: 0,
  headInset: 0,
})

// A translucent fill over the bare desktop loses its contrast, so a floating chat without glass paints solid surfaces.
const solidSurfaces = computed(() => props.floating && !props.glassBackdrop)

/** Whether a foldable composer is folded away. */
const composerFolded = defineModel<boolean>('composerFolded', { default: false })
const viewportLayout = useTemplateRef<InstanceType<typeof ChatViewportLayout>>('viewport-layout')
// A narrow chat has no room for two sides. All messages then start at the left, like a messenger in a narrow window.
const { width: viewportWidth } = useElementSize(() => viewportLayout.value?.$el as HTMLElement | undefined)
const narrowHistory = computed(() => {
  const width = props.settledWidth ?? viewportWidth.value
  return width > 0 && width < 520
})
// A resize takes the messages of the user to the other side. The turn of the message feed moves the messages by itself.
const sideTurn = useChatHistoryTurn({
  history: () => viewportLayout.value?.historyLayer?.querySelector<HTMLElement>('.chat-history-list') ?? null,
})
const reducedMotion = usePreferredReducedMotion()
// A chat that only now shows has no side to come from.
let widthBefore = 0
watch(viewportWidth, (_, before) => widthBefore = before, { flush: 'sync' })
const sideTurns = () => widthBefore > 0 && props.settledWidth === undefined && reducedMotion.value !== 'reduce'
watch(narrowHistory, () => sideTurns() && sideTurn.record(), { flush: 'pre' })
watch(narrowHistory, () => sideTurns() && sideTurn.play(), { flush: 'post' })

const messageComposer = useTemplateRef<HTMLDivElement>('message-composer')
const voiceStatus = useTemplateRef<HTMLDivElement>('voice-status')
const voiceAttachment = useTemplateRef<HTMLDivElement>('voice-attachment')
const voiceButton = useTemplateRef<InstanceType<typeof VoiceInputButton>>('voice-button')
/** A recorded voice message waits for the send button. It can be sent without text. */
const voicePending = shallowRef(false)
/** A recording is open. Dictation writes into the text, so the text stays read-only and send waits until it closes. */
const voiceActive = shallowRef(false)
const lastEnterTime = ref(0)

const chatStore = useChatStore()
const chatSession = useChatSessionStore()
const chatStream = useChatStreamStore()
const backgroundStore = useBackgroundStore()
const journalPreviewStore = useJournalPreviewStore()
const airiCardStore = useAiriCardStore()
const windowCharacterStore = useWindowCharacterStore()

const { activeSessionId, messages } = storeToRefs(chatSession)
const context = useElectronEventaContext()
const visibility = useDocumentVisibility()
watch(
  () => props.chatVisible && visibility.value === 'visible' ? activeSessionId.value : '',
  sessionId => context.value.emit(electronChatSessionShown, sessionId),
  { immediate: true },
)
onScopeDispose(() => context.value.emit(electronChatSessionShown, ''))
const { streamingMessage } = storeToRefs(chatStream)
const { activeTurns, backgroundTasks } = storeToRefs(chatStore)
const { windowCharacter, windowCharacterId } = storeToRefs(windowCharacterStore)
/** A device without characters shows how to create one in place of the history. */
const noCharacter = computed(() => airiCardStore.ready && !windowCharacter.value)
const { activeChatReady: chatReady, activeChatArchived: chatArchived } = storeToRefs(chatStore)
const { t } = useI18n()
const openSettings = useElectronEventaInvoke(electronOpenSettings)
const startLogin = useElectronEventaInvoke(electronAuthStartLogin)
const tools = useLlmToolsStore()
const desktopAvailable = computed(() => {
  const toolIds = tools.tools.map(tool => tool.id)
  return toolIds.some(id => matchesMcpToolId(id, 'computer_observe'))
    && toolIds.some(id => matchesMcpToolId(id, 'computer_act'))
})
const getMcpRuntimeStatus = useElectronEventaInvoke(electronMcpGetRuntimeStatus)
const listMcpTools = useElectronEventaInvoke(electronMcpListTools)
/**
 * Why chat has no desktop tools. Computer Use runs in the bundled Terminal, so its server state and its tools tell it:
 * - `off`: the bundled Terminal is off in the MCP settings.
 * - `not-running`: it is on, but it failed to start or stopped.
 * - `no-control`: the platform has no desktop input. The Wayland backend registers `computer_observe` and no `computer_act`.
 * - `hidden`: the desktop tools run, but one of them is not open to chat.
 */
const { state: desktopGap, execute: refreshDesktopGap } = useAsyncState(async () => {
  const server = (await getMcpRuntimeStatus()).servers.find(server => server.name === bundledTerminalServerName)
  if (!server)
    return 'off'
  if (server.state !== 'running')
    return 'not-running'
  // A qualified tool name limits the Host query to the bundled Terminal.
  const [observe, act] = await Promise.all(['computer_observe', 'computer_act'].map(async toolName =>
    (await listMcpTools({ name: `${bundledTerminalServerName}::${toolName}` })).at(0),
  ))
  if (!act)
    return observe ? 'no-control' : undefined
  if (act.exposure !== 'direct' || observe?.exposure !== 'direct')
    return 'hidden'
  return undefined
}, undefined, { resetOnExecute: false })
const desktopGapLabel = computed(() => {
  const name = t('settings.pages.modules.mcp-server.terminal.title')
  switch (desktopGap.value) {
    case 'off': return t('tamagotchi.stage.chat-window.computer-tools.desktop-off', { name })
    case 'not-running': return t('tamagotchi.stage.chat-window.computer-tools.desktop-not-running', { name })
    case 'no-control': return t('tamagotchi.stage.chat-window.computer-tools.desktop-no-control', { name })
    case 'hidden': return t('tamagotchi.stage.chat-window.computer-tools.desktop-hidden', { name })
  }
})

/** The MCP settings can close every gap except a platform without desktop input. */
const desktopGapInSettings = computed(() => !desktopAvailable.value && desktopGap.value !== undefined && desktopGap.value !== 'no-control')
// The approval of the desktop tools in this chat. A wider mode shows its note in the menu before Main grants it.
const approval = useSessionApproval(activeSessionId)

/** Sends a message of the owner with the tools of the desktop chat. The composer and the actions of a reply use it. */
function sendToChat(payload: ChatSubmitPayload) {
  return chatStore.submit({ ...payload, tools: artistryToolReferences })
}
provide(chatOwnerSendKey, sendToChat)
provide(cardWindowsKey, useCardWindows())

// A message that the owner sends shows in the history at once, and its text flies from the composer into its bubble.
const sendFlight = new ChatSendFlight(() => viewportLayout.value?.flightLayer, () => reducedMotion.value === 'reduce')
const messageInputField = useTemplateRef<InstanceType<typeof BasicTextarea>>('message-input')
watch(activeSessionId, () => sendFlight.cancel())
onScopeDispose(() => sendFlight.cancel())

const composer = useChatComposer<ChatImageAttachment>({
  activeSessionId,
  onSubmit: (submission) => {
    // A send with images shows when the chat stores it. The stored message refers to stored images, so a row that
    // showed the images of the composer first loads them a second time.
    if (submission.attachments.length > 0)
      return
    const field = messageInputField.value?.$el
    // The text flies alone. A reply target sits above the text in the bubble, so that bubble shows in its place.
    sendFlight.launch(
      { id: submission.messageId, text: submission.text, replyToMessageId: submission.replyToMessageId },
      field instanceof HTMLTextAreaElement && !submission.replyToMessageId ? field : undefined,
    )
  },
  // A failed send gives its text back to the composer, so its row and its flight go away. Other sends keep theirs.
  onSubmitFailed: submission => sendFlight.cancel(submission.messageId),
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
const { openImagePreview } = journalPreviewStore
const DOUBLE_ENTER_INTERVAL_MS = 300
const TRAILING_NEWLINES_REGEX = /[\r\n]+$/
type SendMode = 'enter' | 'ctrl-enter' | 'double-enter'
const sendMode = useProfileSetting<SendMode>(defineProfileSetting('chat', 'send-mode', { syncGroup: 'preferences' }), 'enter')
const toolCallWidgets = {
  [IMAGE_JOURNAL_TOOL_NAME]: imageJournalToolCallWidget,
  [WEATHER_TOOL_NAME]: weatherToolCallWidget,
  [COMPUTER_USE_TOOL_NAME]: computerUseToolCallWidget,
  [COMPUTER_USE_READ_IMAGE_TOOL_NAME]: computerUseReadImageToolCallWidget,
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
const isCapturingScreen = shallowRef(false)

function handleManualAttach() {
  fileInput.value?.click()
}

async function handleCaptureScreen(event?: MouseEvent) {
  if (isCapturingScreen.value)
    return

  const initiatingSessionId = activeSessionId.value
  isCapturingScreen.value = true
  try {
    const file = await captureScreenSnapshotFile({
      context: getElectronEventaContext(),
    })
    if (!file || activeSessionId.value !== initiatingSessionId)
      return

    const initialCount = attachments.value.length
    await handleFilePaste([file])
    if (activeSessionId.value !== initiatingSessionId)
      return

    if (event?.shiftKey && !voicePending.value) {
      await until(() => readingImages.value.length).toBe(0)
      if (activeSessionId.value !== initiatingSessionId)
        return

      if (attachments.value.length > initialCount && !imageError.value) {
        if (!messageInput.value.trim()) {
          messageInput.value = t('stage.chat.images.screen-question')
        }
        await handleSend()
      }
    }
  }
  finally {
    isCapturingScreen.value = false
  }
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
const { trackDesktopToolApprovalResolved } = useAnalytics()
const hostApprovals = new HostApprovals(useHostApprovalChannel(), {
  // A message that the feed hides keeps its place but takes no input, so its cards wait above the composer.
  shownToolCalls: () => toolCallIdsOf(historyMessages.value.slice(props.expiredBefore), visibleStreamingMessage.value),
  root: computed(() => viewportLayout.value?.historyLayer),
  // The controls at the top and the composer cover the ends of the history, so a card under them is out of view.
  rootMargin: computed(() => `${-props.headInset}px 0px ${-Math.round(viewportLayout.value?.composerCover ?? 0)}px 0px`),
}, (lane, approved) => {
  trackDesktopToolApprovalResolved({ lane, outcome: approved ? 'approved' : 'rejected' })
})
provide(hostApprovalsKey, hostApprovals)
onScopeDispose(() => hostApprovals.dispose())
// The cards above the composer grow the composer layer from its bottom edge, so the list keeps its end in place.
const unplacedApprovalBox = useTemplateRef<HTMLElement>('unplaced-approvals')
const { holdLeavingItem: holdLeavingApproval } = useListReorderMotion({
  list: () => unplacedApprovalBox.value?.querySelector<HTMLElement>(':scope > div'),
  keys: () => hostApprovals.unplaced.value.map(approval => approval.view.actionId),
  keyOf: item => item.dataset.approvalKey,
  anchor: 'end',
})
// A card that still waits moved into the history, where it shows now, so the copy here hides at once. A decided card
// fades where it was.
function leaveUnplacedApproval(element: Element) {
  holdLeavingApproval(element)
  if (element instanceof HTMLElement && hostApprovals.approvals.get(element.dataset.approvalKey ?? '')?.settled === false)
    element.style.visibility = 'hidden'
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
  /** The layer that holds the composer, over the end of the history. */
  composerLayer: computed(() => viewportLayout.value?.composerLayer ?? null),
})
</script>

<template>
  <ChatViewportLayout
    ref="viewport-layout"
    :composer-at-edge="props.composerFoldable"
    :head-inset="props.headInset"
  >
    <template #history="{ tailInset }">
      <div v-if="noCharacter" :class="['h-full flex items-center justify-center px-3']">
        <NoCharacterState
          :class="['rounded-2xl', solidSurfaces ? 'bg-white dark:bg-neutral-900' : 'bg-white/90 dark:bg-neutral-900/90']"
          @manage="openSettings({ route: '/settings/airi-card' })"
        />
      </div>
      <ChatHistory
        v-else
        :messages="historyMessages"
        :session-id="activeSessionId"
        :assistant-label="assistantLabel"
        :sending="isActiveSessionSending"
        :send-flight="sendFlight"
        :streaming-message="visibleStreamingMessage"
        :tail-inset="tailInset"
        :head-inset="props.headInset"
        :tool-call-widgets="toolCallWidgets"
        :tool-call-addon="HostApprovalCards"
        :surface="solidSurfaces ? 'opaque' : 'translucent'"
        :scrollbar="props.floating ? 'hover' : 'scroll'"
        :passive="props.passive"
        :align-user-start="narrowHistory"
        :class="['transition-[padding] duration-300 ease-out motion-reduce:transition-none', props.dockSide && { left: 'pl-12', right: 'pr-12' }[props.dockSide]]"
        :scrollbar-inset="props.rightResizeBand"
        :expired-before="props.expiredBefore"
        :readonly="chatArchived"
        @delete-message="handleDeleteMessage"
        @reply-message="handleReplyMessage"
        @retry-message="handleRetryMessage($event.index)"
        @tool-call-rerun="handleToolCallRerun"
      />
    </template>

    <template #composer>
      <!-- The tab rides on the composer's top edge, and drops to the bottom edge with a fold. -->
      <Transition name="chat-composer-tab" :css="props.settledWidth !== undefined">
        <button
          v-if="props.composerFoldable"
          :title="composerFolded ? t('tamagotchi.stage.chat-window.composer.show') : t('tamagotchi.stage.chat-window.composer.hide')"
          :aria-label="composerFolded ? t('tamagotchi.stage.chat-window.composer.show') : t('tamagotchi.stage.chat-window.composer.hide')"
          :aria-expanded="!composerFolded"
          :class="[
            'chat-composer-tab mx-auto h-5 w-10 flex items-center justify-center rounded-t-full border border-b-0 outline-none transition-colors',
            'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-300',
            'border-neutral-200 bg-white text-neutral-400 hover:text-primary-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-500 dark:hover:text-primary-400',
          ]"
          @click="composerFolded = !composerFolded"
        >
          <div :class="[composerFolded ? 'i-solar:alt-arrow-up-linear' : 'i-solar:alt-arrow-down-linear', 'size-4']" />
        </button>
      </Transition>
      <ChatProviderSetupCallout
        v-if="!chatReady && !noCharacter"
        :class="['mx-2 mb-1']"
        @configure="openSettings({ route: '/settings/providers' })"
        @sign-in="startLogin()"
      />
      <ChatArchivedSessionCallout v-else-if="chatArchived" :class="['mx-2 mb-1']" />
      <!-- An action whose place in the history is out of view, for example in another session, asks here. -->
      <AnimatedHeight align="end" from-empty>
        <div ref="unplaced-approvals">
          <TransitionGroup
            v-bind="LIST_ROW_TRANSITION"
            tag="div"
            :class="['relative mx-2 flex flex-col gap-1']"
            @before-leave="leaveUnplacedApproval"
          >
            <div
              v-for="waiting in hostApprovals.unplaced.value"
              :key="waiting.view.actionId"
              :data-approval-key="waiting.view.actionId"
              :data-host-approval="waiting.view.actionId"
              :class="['pb-1']"
            >
              <ChatApprovalCard :calls="[{ toolCallId: waiting.cardId, toolName: 'host-approval' }]" />
            </div>
          </TransitionGroup>
        </div>
      </AnimatedHeight>
      <!-- A device without characters has nobody to write to. The history shows how to create one instead. -->
      <div
        v-show="!noCharacter"
        ref="message-composer"
        :class="[
          'min-h-0 max-h-full flex flex-col gap-1 overflow-hidden rounded-2xl',
          // The floating chat fades the composer while it turns into or out of the message feed.
          'chat-composer',
          // A foldable composer leaves the bottom edge to its folded tab.
          props.composerFoldable ? 'chat-composer-foldable mb-4' : '',
          props.composerFoldable && composerFolded ? 'chat-composer-folded' : '',
          // The composer layer clips overflow, which would cut a ring or a
          // shadow; a border stays inside the box.
          solidSurfaces
            ? 'border border-neutral-200 bg-white p-2 dark:border-neutral-800 dark:bg-neutral-900'
            : [
              // The composer is a step lighter than the chat surface in dark mode, so it stands out on the solid chat.
              'bg-neutral-100/70 p-2 backdrop-blur-xl dark:bg-neutral-800/70',
              'transition-colors duration-200 ease-out focus-within:bg-neutral-100 dark:focus-within:bg-neutral-800 motion-reduce:transition-none',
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
          <div :class="['px-1']">
            <ChatTaskContextPanel
              :key="activeSessionId"
              :session-id="activeSessionId"
              :state="chatStore.taskContexts"
              :enable="chatStore.enableTaskContexts"
              :disable="chatStore.disableTaskContexts"
              :create="chatStore.createTaskContext"
              :select="chatStore.selectTaskContext"
              :pin="chatStore.pinTaskEvidence"
              :revoke="chatStore.revokeTaskEvidence"
            />
            <ChatComposerNotices />
          </div>
          <ChatReplyPreview
            :target="replyTarget"
            @cancel="handleCancelReply"
          />
          <!-- The open `/` menu takes its keys first, so Enter picks a row instead of sending. -->
          <ChatCommandMenu ref="command-menu" v-slot="{ attrs, keydown }" :composer="composer">
            <BasicTextarea
              ref="message-input"
              v-bind="attrs"
              v-model="messageInput"
              :submit-on-enter="false"
              :readonly="voiceActive"
              :placeholder="t('stage.message')"
              :class="[
                'ph-no-capture w-full resize-none overflow-y-auto border-0 bg-transparent px-2 font-medium outline-none [scrollbar-gutter:stable]',
                'max-h-[10lh]',
                // The minimum is the whole height of one line, so the height follows it when the surface changes.
                solidSurfaces ? 'min-h-[2lh] py-2' : 'min-h-[calc(1lh+0.5rem)] py-1',
                'text-neutral-700 placeholder:text-neutral-400 dark:text-neutral-200 dark:placeholder:text-neutral-500',
                'transition-colors duration-200 ease-out motion-reduce:transition-none',
                // The placeholder shows after a sent text has left the field, so the two never cover each other.
                'placeholder:transition-opacity placeholder:duration-200 placeholder:ease-linear',
                sendFlight.flying.value ? 'placeholder:opacity-0' : '',
              ]"
              @compositionstart="isComposing = true"
              @compositionend="isComposing = false"
              @keydown="(event: KeyboardEvent) => keydown(event) || handleMessageInputKeydown(event)"
              @paste-file="handleFilePaste"
            />
          </ChatCommandMenu>
        </div>
        <div data-testid="chat-composer-actions" :class="['flex shrink-0 items-center gap-1 pt-1']">
          <ContextInspector />
          <GhostButton
            size="unset"
            :class="['size-9 transition-colors duration-200 motion-reduce:transition-none']"
            :title="t('stage.chat.images.attach')"
            :aria-label="t('stage.chat.images.attach')"
            @click="handleManualAttach"
          >
            <span :class="['i-solar:paperclip-bold-duotone h-5 w-5']" />
          </GhostButton>
          <GhostButton
            data-testid="chat-screen-capture-button"
            size="unset"
            :class="['size-9 transition-colors duration-200 motion-reduce:transition-none']"
            :title="t('stage.chat.images.capture-screen')"
            :aria-label="t('stage.chat.images.capture-screen')"
            :disabled="isCapturingScreen"
            @click="handleCaptureScreen"
          >
            <span
              :class="[
                isCapturingScreen ? 'i-svg-spinners:ring-resize' : 'i-solar:screencast-bold-duotone',
                'h-5 w-5',
              ]"
            />
          </GhostButton>
          <DropdownMenu side="top" :content-class="['w-80']" @update:open="$event ? (approval.refresh(), refreshDesktopGap()) : (approval.consent.value = undefined)">
            <template #trigger>
              <GhostButton
                size="unset"
                data-testid="approval-menu-trigger"
                :class="['size-9']"
                :active="approval.active.value"
                :aria-label="approval.active.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-active') : t('tamagotchi.stage.chat-window.computer-tools.label')"
                :title="approval.active.value ? t('tamagotchi.stage.chat-window.computer-tools.approval-active') : t('tamagotchi.stage.chat-window.computer-tools.label')"
              >
                <span :class="['i-solar:monitor-bold-duotone size-5 shrink-0']" />
              </GhostButton>
            </template>
            <!-- The note and the way to the settings follow the microphone menu of the composer. -->
            <p
              v-if="!desktopAvailable && desktopGap"
              data-testid="desktop-gap-note"
              role="note"
              :class="['flex items-start gap-2 px-2 py-1.5 text-xs leading-relaxed', 'text-neutral-500 dark:text-neutral-400']"
            >
              <span aria-hidden="true" :class="['i-solar:info-circle-linear mt-0.5 size-4 shrink-0']" />
              <span>{{ desktopGapLabel }}</span>
            </p>
            <p :class="['px-2 pt-1.5 text-xs text-neutral-500 font-semibold tracking-wide uppercase dark:text-neutral-400']">
              {{ t('tamagotchi.stage.chat-window.computer-tools.approval-section') }}
            </p>
            <ApprovalLane
              v-for="lane in (['terminal', 'computer_use'] as const)"
              :key="lane"
              :lane="lane"
              :mode="approval.modes.value[lane]"
              :details="approval.details.value[lane]"
              :consent="approval.consent.value?.lane === lane ? approval.consent.value : undefined"
              :remember="approval.remember.value"
              :now="approval.now.value"
              @select="approval.choose(lane, $event)"
              @agree="approval.agree()"
              @dismiss="approval.consent.value = undefined"
              @update:remember="approval.remember.value = $event"
            />
            <p v-if="approval.error.value" :class="['px-2 py-1.5 break-words text-xs text-red-600 dark:text-red-400']" role="alert">
              {{ approval.error.value }}
            </p>
            <template v-if="desktopGapInSettings">
              <MenuSeparator />
              <MenuItem data-testid="open-mcp-settings" @select="openSettings({ route: '/settings/modules/mcp' })">
                <span :class="['flex-1']">{{ t('tamagotchi.stage.chat-window.computer-tools.open-mcp-settings') }}</span>
                <span aria-hidden="true" :class="['i-solar:alt-arrow-right-linear size-4 shrink-0 opacity-60']" />
              </MenuItem>
            </template>
          </DropdownMenu>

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
              :tools="artistryToolReferences"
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
              <span :class="['i-solar:stop-bold-duotone h-4 w-4']" />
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
            class="hidden"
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
    background-color 250ms ease,
    border-color 250ms ease,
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
</style>
