<script setup lang="ts">
import type { ChatHistoryReplyPayload } from '@proj-airi/stage-ui/components/scenarios/chat'
import type { AnnouncementClient } from '@proj-airi/stage-ui/composables/announcements'
import type { ChatHistoryItem } from '@proj-airi/stage-ui/types/chat'

import { useThreeViewControl } from '@proj-airi/stage-ui-three'
import { CharacterRail, ChatBackgroundTasks, ChatHistory, Swipeable } from '@proj-airi/stage-ui/components'
import { NoCharacterState } from '@proj-airi/stage-ui/components/scenarios/characters'
import { ChatArchivedSessionCallout, ChatCommandMenu, ChatComposerAddMenu, ChatComposerNotices, ChatComposerVoiceInput, ChatImageAttachmentPreview, chatOwnerSendKey, ChatProviderSetupCallout, ChatReplyPreview, ChatSessionsDrawer, useChatImages, useCommandMenu, useStartVoiceCall, VoiceCallCapsule, VoicePresence } from '@proj-airi/stage-ui/components/scenarios/chat'
import { ModelPlacementPanel, ModelPlacementSurface } from '@proj-airi/stage-ui/components/scenarios/settings/model-settings'
import { useAudioAnalyzer } from '@proj-airi/stage-ui/composables'
import { useActiveChatName } from '@proj-airi/stage-ui/composables/use-active-chat-name'
import { useCharacterPick } from '@proj-airi/stage-ui/composables/use-character-pick'
import { useCharacterPreviews } from '@proj-airi/stage-ui/composables/use-character-previews'
import { useAudioContext } from '@proj-airi/stage-ui/stores/audio'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useWindowCharacterStore } from '@proj-airi/stage-ui/stores/character'
import { useChatStore } from '@proj-airi/stage-ui/stores/chat'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useChatStreamStore } from '@proj-airi/stage-ui/stores/chat/stream-store'
import { useL2dViewControl } from '@proj-airi/stage-ui/stores/live2d'
import { useContextBridgeStore } from '@proj-airi/stage-ui/stores/mods/api/context-bridge'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useSettings, useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { useSettingsStageModel } from '@proj-airi/stage-ui/stores/settings/stage-model'
import { useVoiceCallStore } from '@proj-airi/stage-ui/stores/voice-call'
import { Alert, Avatar, BasicButton, BasicTextarea, ProgressiveBlur, SideDrawer } from '@proj-airi/ui'
import { useFocusWithin } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onUnmounted, provide, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import ViewControls from './InteractiveArea/Actions/ViewControls.vue'
import MobileSettingsDrawer from './mobile-settings-drawer.vue'
import MobileHeader from './MobileHeader.vue'

import { useChatInterruption } from '../../composables/use-chat-interruption'
import { useDrawerPush } from '../../composables/use-drawer-push'
import { useMobileInteractiveAreaLayout } from '../../composables/use-mobile-interactive-area-layout'
import { publishStagePush } from '../../composables/use-stage-push'
import { useChatToolCallRerun } from '../../composables/useChatToolCallRerun'
import { useStopSpeakingButton } from '../../composables/useStopSpeakingButton'
import { useStageChatComposerStore } from '../../stores/chat-composer'

const props = defineProps<{
  /** Enables Cloud announcements inside the mobile menu drawer when set by the host. */
  announcementsClient?: AnnouncementClient
  /** Optional SemVer client version forwarded to Cloud (`null` pauses until resolved). */
  announcementsClientVersion?: string | null
}>()

const emit = defineEmits<{
  /** Reports the stable height and offset that keep the Stage in the same screen position. */
  stageViewportChange: [viewport: { height: number, offsetTop: number }]
}>()

const chatOrchestrator = useChatStore()
const chatSession = useChatSessionStore()
const chatStream = useChatStreamStore()
const { activeSessionId, messages } = storeToRefs(chatSession)
const { streamingMessage } = storeToRefs(chatStream)
const { activeTurns, backgroundTasks } = storeToRefs(chatOrchestrator)
const { isReceivingRemoteStream } = storeToRefs(useContextBridgeStore())
const { activeChatReady: chatReady, activeChatArchived: chatArchived } = storeToRefs(chatOrchestrator)
const historyMessages = computed(() => messages.value)
const isActiveSessionSending = computed(() => (
  (activeTurns.value.some(turn => turn.sessionId === activeSessionId.value))
  || isReceivingRemoteStream.value
))
const visibleStreamingMessage = streamingMessage
const { rerunToolCall } = useChatToolCallRerun()
const { composer, send: sendToChat } = useStageChatComposerStore()
// The actions of a reply send through the send of the composer, so they take the same path as a typed message.
provide(chatOwnerSendKey, sendToChat)
const {
  attachments,
  removeAttachment,
  clearReplyForMessage,
  draft: messageInput,
  isComposing,
  replyTarget,
  selectReply,
  sendError,
} = composer
const { accept: imageAccept, addFiles, selectFiles, error: imageError, pending: pendingImages } = useChatImages(composer, () => activeSessionId.value)
const imageInput = useTemplateRef<HTMLInputElement>('imageInput')
/** A recording bar or the walkie-talkie bar covers the input bubble, so the text is hidden under it. */
const voiceCovering = shallowRef(false)
/** A recording is open. Its transcript is not in the text yet, so send waits until it closes. */
const voiceRecording = shallowRef(false)
/** A recorded voice message waits for the send button. It can be sent without text. */
const voicePending = shallowRef(false)
const voiceInput = useTemplateRef<InstanceType<typeof ChatComposerVoiceInput>>('voiceInput')
const voiceAttachment = useTemplateRef<HTMLElement>('voiceAttachment')
const voiceSurface = useTemplateRef<HTMLElement>('voiceSurface')
const router = useRouter()
const authStore = useAuthStore()
const call = useVoiceCallStore()
const startVoiceCall = useStartVoiceCall(route => router.push(route), () => !voiceRecording.value)
const hasSubmission = computed(() => !!messageInput.value.trim() || attachments.value.length > 0)
const { open: commandMenuOpen, items: commandMenuItems, active: commandMenuActive, pick: pickCommandRow, holdSend: holdCommandSend, onKeydown: commandMenuKeydown } = useCommandMenu(composer)
const messageInputField = useTemplateRef<{ $el?: HTMLElement }>('message-input')

/** A tap on a row of the `/` menu writes the recipe into the draft. The field keeps the focus, so the owner types on. */
function pickCommand(index: number) {
  pickCommandRow(index)
  messageInputField.value?.$el?.focus?.()
}
const { showStopAction, stopActiveResponse, submitInterruptingResponse } = useChatInterruption({
  sessionId: activeSessionId,
  generating: isActiveSessionSending,
  hasSubmission,
  submit: async (hooks) => {
    await composer.submit({
      beforeSend: hooks && (submission => hooks.beforeSend(submission.sessionId)),
      afterSendStarted: hooks && (submission => hooks.afterSendStarted(submission.sessionId)),
    })
  },
})

async function handleDeleteMessage(payload: { message: ChatHistoryItem, index: number }) {
  const { index, message } = payload
  await chatOrchestrator.deleteMessage({
    sessionId: activeSessionId.value,
    messageId: message?.id,
    index,
  })
  clearReplyForMessage(message)
}

async function handleRetryMessage(index: number) {
  await chatOrchestrator.retry({ sessionId: activeSessionId.value, index })
}

const mobileInteractiveArea = useTemplateRef<HTMLElement>('mobileInteractiveArea')
const messageComposer = useTemplateRef<HTMLElement>('messageComposer')
const inputBubble = useTemplateRef<HTMLElement>('inputBubble')
const { focused: inputBubbleFocused } = useFocusWithin(inputBubble)
/**
 * An idle composer is narrower, so more of the stage shows. It widens while the user types or a draft, a reply, or a
 * recording is in it. Then the text does not reflow when the keyboard closes.
 */
const composerExpanded = computed(() => inputBubbleFocused.value || hasSubmission.value || !!replyTarget.value || voiceCovering.value || voicePending.value || call.active)
const interactionControls = useTemplateRef<HTMLElement>('interactionControls')
const controlsIsland = useTemplateRef<HTMLElement>('controlsIsland')
const controlsIslandContent = useTemplateRef<HTMLElement>('controlsIslandContent')
const {
  chatHistoryStyle,
  controlsIslandOverflowing,
  controlsIslandStyle,
  messageComposerStyle,
  stableViewportHeight,
  viewportOffsetTop,
  viewportStyle: mobileInteractiveAreaStyle,
} = useMobileInteractiveAreaLayout({
  area: interactionControls,
  controlsIsland,
  controlsIslandContent,
  messageComposer,
  viewport: mobileInteractiveArea,
})

watch(
  [stableViewportHeight, viewportOffsetTop],
  ([height, offsetTop]) => emit('stageViewportChange', { height, offsetTop }),
  { immediate: true },
)

const mobileInteractiveAreaClass = [
  'pointer-events-none fixed inset-x-0 top-0 z-20 w-full',
  'flex flex-col',
  'pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]',
]
const chatHistoryClass = [
  'pointer-events-auto relative z-20',
  'w-full self-start px-3 pb-3',
]
const controlsIslandClass = computed(() => [
  'absolute right-0 translate-y-[-100%]',
  'max-w-full overflow-y-auto overscroll-contain px-3 py-3 font-sans scrollbar-none',
  'transition-[height] duration-250 ease-out',
  controlsIslandOverflowing.value && [
    '[-webkit-mask-image:linear-gradient(to_bottom,transparent_0,black_1rem,black_calc(100%_-_1rem),transparent_100%)]',
    '[mask-image:linear-gradient(to_bottom,transparent_0,black_1rem,black_calc(100%_-_1rem),transparent_100%)]',
    '[-webkit-mask-repeat:no-repeat] [mask-repeat:no-repeat]',
  ],
])
const { themeColorsHueDynamic } = storeToRefs(useSettings())
const { stageModelRenderer, stageModelSelected } = storeToRefs(useSettingsStageModel())
const l2dViewControl = useL2dViewControl()
const { scale: modelScale, position: modelPosition } = l2dViewControl
const threeViewControl = useThreeViewControl()
const viewControlsAvailable = computed(() => stageModelRenderer.value === 'live2d' || stageModelRenderer.value === 'vrm')
const viewControlsEnabled = computed(() => {
  if (stageModelRenderer.value === 'live2d')
    return l2dViewControl.viewControlsEnabled.value
  if (stageModelRenderer.value === 'vrm')
    return threeViewControl.viewControlsEnabled.value
  return false
})
const settingsAudioDevice = useSettingsAudioDevice()
const { listening, stream } = storeToRefs(settingsAudioDevice)

const { t } = useI18n()

/** The side drawer with the characters and the chats of the current character. */
const contactsOpen = shallowRef(false)
const { windowCharacter, windowCharacterId } = storeToRefs(useWindowCharacterStore())
const characterPreviews = useCharacterPreviews()
const activeCharacterName = computed(() => windowCharacter.value?.name ?? t('stage.character-switcher.empty'))
const assistantLabel = computed(() => windowCharacter.value?.name?.trim() || undefined)
const cardsReady = computed(() => useAiriCardStore().ready)
/** A device without characters shows how to create one in place of the history. */
const noCharacter = computed(() => cardsReady.value && !windowCharacter.value)
/** The second line of the title names the open chat, as its row does, so the user knows where they are without the drawer. */
const activeChatName = useActiveChatName()
/** A pick on the rail of the drawer opens the last chat of the character, as the panel of a wide screen does. See `useCharacterPick`. */
const { selectCharacter } = useCharacterPick()

/** The drawer pushes the conversation toward the end, as the list does in the chat panel of a wide screen. */
const { style: drawerPushStyle } = useDrawerPush({
  open: contactsOpen,
  drawer: () => document.querySelector<HTMLElement>('[data-testid="contacts-drawer"]'),
})

// A prompt of the app over the stage reads the same push, so the drawer moves it with the buttons of the stage.
publishStagePush(drawerPushStyle)

/** Settings are a page of their own, so the drawer closes before the page opens. */
function openFromContacts(path: string) {
  contactsOpen.value = false
  void router.push(path)
}

const { audioContext } = useAudioContext()
const { startAnalyzer, stopAnalyzer } = useAudioAnalyzer()
let analyzerSource: MediaStreamAudioSourceNode | undefined

async function openViewControls() {
  closeViewControls()

  if (stageModelRenderer.value === 'live2d')
    l2dViewControl.viewControlsEnabled.value = true
  else if (stageModelRenderer.value === 'vrm')
    threeViewControl.viewControlsEnabled.value = true

  await nextTick()
  mobileInteractiveArea.value
    ?.querySelector<HTMLButtonElement>('[data-testid="view-controls-close-button"]')
    ?.focus()
}

/** Ends the temporary edit mode while retaining the saved model placement. */
function closeViewControls() {
  l2dViewControl.viewControlsEnabled.value = false
  threeViewControl.viewControlsEnabled.value = false
}

async function exitViewControls() {
  closeViewControls()
  await nextTick()
  mobileInteractiveArea.value
    ?.querySelector<HTMLButtonElement>('[data-testid="mobile-settings-button"]')
    ?.focus()
}

watch(stageModelRenderer, (renderer) => {
  const exitsViewControls = (renderer !== 'live2d' && l2dViewControl.viewControlsEnabled.value)
    || (renderer !== 'vrm' && threeViewControl.viewControlsEnabled.value)
  if (exitsViewControls) {
    void exitViewControls()
    return
  }

  if (renderer !== 'live2d')
    l2dViewControl.viewControlsEnabled.value = false
  if (renderer !== 'vrm')
    threeViewControl.viewControlsEnabled.value = false
}, { immediate: true })

function handleViewControlsKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !viewControlsEnabled.value)
    return

  event.preventDefault()
  void exitViewControls()
}

function isMobileDevice() {
  return /Mobi|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)
}

const { speechMuted, toggleSpeechMuted } = useStopSpeakingButton()
const characterVoiceEnabled = computed({
  get: () => !speechMuted.value,
  set: (value) => {
    if (value === speechMuted.value)
      toggleSpeechMuted()
  },
})

async function handleReplyMessage(payload: ChatHistoryReplyPayload) {
  selectReply(payload)
  await nextTick()
  inputBubble.value?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
}

async function handleCancelReply() {
  composer.clearReply()
  await nextTick()
  inputBubble.value?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
}

async function handleSubmit() {
  if (!isMobileDevice()) {
    await handleSend()
  }
}

/**
 * The keys of the message field. The open `/` menu takes its keys first, so one key never picks a row and sends. An
 * Enter that the menu leaves submits as the field does on its own: without Shift, and `handleSubmit` sends on a desktop only.
 */
function handleMessageKeydown(event: KeyboardEvent) {
  if (commandMenuKeydown(event))
    return
  if (event.code === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void handleSubmit()
  }
}

async function handleSend() {
  // A code word that several recipes share waits for a pick, so the message names the recipe that the owner chose. The
  // field takes the focus back, where the menu shows those recipes.
  if (holdCommandSend()) {
    messageInputField.value?.$el?.focus?.()
    return
  }

  // The draft stays in the composer while the setup callout or the archived callout is shown.
  if (voiceRecording.value || pendingImages.value || !chatReady.value || chatArchived.value)
    return

  // A waiting voice message takes the composer text into the same user message.
  const voice = await voiceInput.value?.sendPending(messageInput.value, composer.command.value?.recipeId)
  if (voice === 'sent')
    messageInput.value = ''
  // A failed send keeps the text for a retry. A send that still runs, for example after a double Enter, clears it itself.
  if (voice && voice !== 'none')
    return

  await submitInterruptingResponse()
}

function teardownAnalyzer() {
  try {
    analyzerSource?.disconnect()
  }
  catch { }
  analyzerSource = undefined
  stopAnalyzer()
}

async function setupAnalyzer() {
  teardownAnalyzer()
  if (!listening.value || !stream.value)
    return
  if (audioContext.state === 'suspended')
    await audioContext.resume()
  const analyser = startAnalyzer(audioContext)
  if (!analyser)
    return
  analyzerSource = audioContext.createMediaStreamSource(stream.value)
  analyzerSource.connect(analyser)
}

watch([listening, stream], () => {
  setupAnalyzer()
}, { immediate: true })

onUnmounted(() => {
  closeViewControls()
  teardownAnalyzer()
})
</script>

<template>
  <div
    ref="mobileInteractiveArea"
    data-testid="mobile-interactive-area"
    :class="mobileInteractiveAreaClass"
    :style="[mobileInteractiveAreaStyle, drawerPushStyle]"
    @keydown="handleViewControlsKeydown"
  >
    <ModelPlacementSurface
      v-if="viewControlsEnabled && stageModelRenderer === 'live2d'"
      :key="stageModelSelected"
      v-model:scale="modelScale"
      v-model:position="modelPosition"
      :class="['pointer-events-auto']"
    />
    <MobileHeader v-if="!viewControlsEnabled">
      <!-- The avatar of the current character opens the side drawer, as a swipe to the right over the chat does. -->
      <BasicButton
        size="unset"
        data-testid="contacts-drawer-button"
        :class="[
          'pointer-events-auto size-11 shrink-0 rounded-full p-0.5 backdrop-blur-md',
          'bg-neutral-50/70 text-neutral-600 dark:bg-neutral-900/70 dark:text-neutral-300',
          'focus-visible:outline-2 focus-visible:outline-primary-500',
        ]"
        :title="t('stage.chat.sessions.title')"
        :aria-label="t('stage.chat.sessions.title')"
        aria-haspopup="dialog"
        :aria-expanded="contactsOpen"
        @click="contactsOpen = true"
      >
        <!-- Display model previews are portrait. Align them to the top so the circle keeps the head. -->
        <Avatar
          :src="characterPreviews.get(windowCharacterId)"
          :class="['block size-10 rounded-full bg-neutral-200/70 text-neutral-600 dark:bg-neutral-700/70 dark:text-neutral-300', '[&_[data-avatar-image]]:object-top']"
        >
          <template #fallback>
            <span v-if="noCharacter" aria-hidden="true" :class="['i-solar:user-plus-linear size-5']" />
            <span v-else :class="['text-base font-semibold']">{{ activeCharacterName.slice(0, 1) }}</span>
          </template>
        </Avatar>
      </BasicButton>
      <!-- The name is the title of the stage, and the line below it names the open chat. The side drawer changes both. -->
      <div :class="['min-w-0 flex flex-1 flex-col items-center px-2 leading-tight']">
        <span data-testid="active-character-name" :class="['max-w-full truncate text-base font-semibold text-neutral-700 dark:text-neutral-200']">
          {{ activeCharacterName }}
        </span>
        <span
          v-if="!noCharacter"
          data-testid="active-chat-title"
          :class="[
            'max-w-full truncate text-xs',
            activeChatName ? 'text-neutral-600 dark:text-neutral-400' : 'text-neutral-500 dark:text-neutral-500',
          ]"
        >
          {{ activeChatName ?? t('stage.chat.sessions.new-chat-fallback') }}
        </span>
      </div>
      <div :class="['flex shrink-0 items-center gap-2']">
        <slot name="header-actions" />
        <MobileSettingsDrawer
          v-model:character-voice-enabled="characterVoiceEnabled"
          :view-controls-available="viewControlsAvailable"
          :announcements-client="props.announcementsClient"
          :announcements-client-version="props.announcementsClientVersion"
          @open-view-controls="openViewControls"
        />
      </div>
    </MobileHeader>
    <MobileHeader v-else>
      <BasicButton
        size="unset"
        data-testid="view-controls-close-button"
        :title="t('stage.mobile-tools.close-view')"
        :aria-label="t('stage.mobile-tools.close-view')"
        :class="[
          'pointer-events-auto ml-auto size-11 rounded-full backdrop-blur-md',
          'bg-neutral-50/70 text-neutral-600 dark:bg-neutral-900/70 dark:text-neutral-300',
          'focus-visible:outline-2 focus-visible:outline-primary-500',
        ]"
        @click="exitViewControls"
      >
        <span aria-hidden="true" :class="['i-solar:close-circle-outline size-6']" />
      </BasicButton>
    </MobileHeader>
    <!-- A swipe to the right over the chat opens the side drawer. A swipe to the left on a message still replies to it. -->
    <Swipeable
      direction="right"
      :threshold="56"
      :enabled="!viewControlsEnabled && !contactsOpen"
      :class="[
        'min-h-0 flex flex-1 flex-col justify-end overflow-hidden',
      ]"
      @commit="contactsOpen = true"
    >
      <NoCharacterState
        v-if="noCharacter && !viewControlsEnabled"
        :class="['mx-3 mb-3 rounded-2xl', 'bg-white/90 dark:bg-neutral-900/90']"
        @manage="router.push('/settings/airi-card')"
      />
      <KeepAlive>
        <Transition name="fade">
          <ChatHistory
            v-if="!viewControlsEnabled && !noCharacter"
            variant="mobile"
            :messages="historyMessages"
            :session-id="activeSessionId"
            :assistant-label="assistantLabel"
            :sending="isActiveSessionSending"
            :streaming-message="visibleStreamingMessage"
            :readonly="chatArchived"
            class="chat-history"
            :style="chatHistoryStyle"
            :class="chatHistoryClass"
            @delete-message="handleDeleteMessage"
            @reply-message="handleReplyMessage"
            @retry-message="handleRetryMessage($event.index)"
            @tool-call-rerun="rerunToolCall"
          />
        </Transition>
      </KeepAlive>
    </Swipeable>
    <div
      v-show="!viewControlsEnabled"
      ref="interactionControls"
      data-testid="mobile-interaction-controls"
      :class="[
        'pointer-events-auto relative w-full shrink-0 self-end',
      ]"
    >
      <!--
        The stage shows through the input area with a blur that grows toward the bottom edge, so the composer and a call
        stay readable over any character or background. It reaches above the controls to fade in softly.
      -->
      <div aria-hidden="true" data-testid="mobile-input-backdrop" :class="['pointer-events-none absolute inset-x-0 bottom-0 -top-16 -z-1']">
        <ProgressiveBlur edge="bottom" :strength="call.active ? 32 : 16" />
        <div :class="['absolute inset-0 bg-gradient-to-b from-transparent to-neutral-50/60 dark:to-neutral-950/60']" />
      </div>
      <div :class="['absolute left-0 top-2 z-30 -translate-y-full px-3 font-sans']">
        <div :class="['flex flex-col gap-1']">
          <slot name="status" />
        </div>
      </div>
      <div
        ref="controlsIsland"
        data-testid="mobile-controls-island"
        :class="controlsIslandClass"
        :style="controlsIslandStyle"
      >
        <div
          ref="controlsIslandContent"
          :class="[
            'flex flex-col gap-1',
          ]"
        >
          <!-- Discord on a phone: the characters on the left, the chats of the current character beside them. -->
          <SideDrawer v-model="contactsOpen" :title="t('stage.chat.sessions.title')">
            <div data-testid="contacts-drawer" :class="['min-h-0 flex flex-1']">
              <CharacterRail
                variant="docked"
                :class="['bg-neutral-100 dark:bg-neutral-950/60']"
                @select="selectCharacter"
                @manage="openFromContacts('/settings/airi-card')"
              />
              <ChatSessionsDrawer
                v-model="contactsOpen"
                desktop-mode="inline"
                touch
                :class="['min-w-0 flex-1']"
                @open-character-settings="characterId => openFromContacts(`/settings/airi-card/${encodeURIComponent(characterId)}`)"
              />
            </div>
          </SideDrawer>
        </div>
      </div>
      <!-- Speech and drafts show above the composer, also during a call. The call itself is the capsule at the top. -->
      <div :class="['flex justify-center px-3 pb-1 empty:hidden']">
        <VoicePresence />
      </div>
      <div :class="['px-3 pb-1 empty:hidden']">
        <ChatComposerNotices />
      </div>
      <ChatProviderSetupCallout
        v-if="!chatReady && !noCharacter"
        :class="['mx-3']"
        @configure="router.push('/settings/providers')"
        @sign-in="authStore.requestLogin()"
      />
      <ChatArchivedSessionCallout v-else-if="chatArchived" :class="['mx-3']" />
      <!-- A device without characters has nobody to write to. The history shows how to create one instead. -->
      <div
        v-show="!noCharacter"
        ref="messageComposer"
        data-testid="mobile-message-composer"
        :class="[
          'max-h-100dvh max-w-100dvw w-full',
          'flex gap-2 pt-2',
          '[transition-property:padding-left,padding-right] duration-250 ease-out motion-reduce:transition-none',
          composerExpanded ? 'px-3' : 'px-7',
        ]"
        :style="messageComposerStyle"
      >
        <ChatComposerAddMenu
          size="md"
          :in-call="call.active"
          :recording="voiceRecording"
          :class="[
            'self-end backdrop-blur-md',
            'border-2 border-solid border-neutral-200/60 bg-neutral-100/80',
            'dark:border-neutral-700/60 dark:bg-neutral-950/80',
          ]"
          @attach-images="imageInput?.click()"
          @call="startVoiceCall"
        />
        <input ref="imageInput" type="file" :accept="imageAccept" multiple :class="['hidden']" @change="selectFiles">
        <div
          ref="inputBubble"
          data-testid="mobile-input-bubble"
          :class="[
            'relative min-h-10 min-w-0 flex flex-1 flex-col justify-center overflow-hidden rounded-[1lh]',
            'border-2 border-solid border-neutral-200/60 bg-neutral-100/80 backdrop-blur-md',
            'dark:border-neutral-700/60 dark:bg-neutral-950/80',
          ]"
        >
          <ChatReplyPreview
            :target="replyTarget"
            :class="['w-full', voiceCovering && 'invisible']"
            @cancel="handleCancelReply"
          />
          <ChatBackgroundTasks :tasks="backgroundTasks" @stop="task => chatOrchestrator.stopBackgroundTask(task.sessionId)" @dismiss="task => chatOrchestrator.dismissBackgroundTask(task.sessionId)" />
          <div v-if="attachments.length" :class="['flex gap-2 overflow-x-auto p-2', voiceCovering && 'invisible']">
            <ChatImageAttachmentPreview v-for="(attachment, index) in attachments" :key="attachment.previewId" :file="attachment.file" @remove="removeAttachment(index)" />
          </div>
          <div ref="voiceAttachment" :class="['px-2 pt-2 empty:hidden', voiceCovering && 'invisible']" />
          <p v-if="imageError" role="alert" :class="['px-3 py-1 text-xs text-red-600 dark:text-red-400']">
            {{ imageError }}
          </p>
          <Alert v-if="sendError" tone="danger" live="assertive">
            {{ t('stage.chat.composer.send-failed', { error: sendError }) }}
          </Alert>
          <p v-if="pendingImages" role="status" :class="['px-3 py-1 text-xs text-neutral-500']">
            {{ t('stage.chat.images.reading') }}
          </p>
          <div :class="['flex items-end']">
            <!-- The recording status and the walkie-talkie bar cover the text here. The microphone stays beside it. -->
            <div ref="voiceSurface" :class="['relative min-w-0 flex flex-1 rounded-[1lh]']">
              <ChatCommandMenu :open="commandMenuOpen" :items="commandMenuItems" :active="commandMenuActive" @pick="pickCommand" @hover="index => commandMenuActive = index">
                <BasicTextarea
                  ref="message-input"
                  v-model="messageInput"
                  :submit-on-enter="false"
                  autocomplete="off"
                  autocapitalize="off"
                  autocorrect="off"
                  :spellcheck="false"
                  :placeholder="t('stage.message')"
                  :class="[
                    'font-cute',
                    'max-h-[10lh] min-h-[calc(1lh+4px+4px)] min-w-0 flex-1 resize-none overflow-y-scroll scrollbar-none',
                    // The 2px margins center one line of text against the 36px microphone in the bubble.
                    'my-0.5 border-2 border-solid border-transparent bg-transparent py-0.5 pl-4 pr-1 outline-none',
                    'text-neutral-500 dark:text-neutral-100',
                    'transition-colors duration-250 ease-in-out hover:text-neutral-600 dark:hover:text-neutral-200',
                    'placeholder:text-[14px] placeholder:vertical-middle placeholder:leading-6 placeholder:text-neutral-400',
                    'placeholder:transition-all placeholder:duration-250 placeholder:ease-in-out placeholder:hover:text-neutral-500 dark:placeholder:text-neutral-500 dark:placeholder:hover:text-neutral-400',
                    themeColorsHueDynamic ? 'transition-colors-none placeholder:transition-colors-none' : undefined,
                    voiceCovering && 'invisible',
                  ]"
                  default-height="1lh"
                  @keydown="handleMessageKeydown"
                  @paste-file="addFiles"
                  @compositionstart="isComposing = true"
                  @compositionend="isComposing = false"
                />
              </ChatCommandMenu>
            </div>
            <!-- A call listens already, so the microphone becomes the mute button of the call. -->
            <BasicButton
              v-if="call.active"
              size="unset"
              type="button"
              data-testid="mobile-call-mute"
              :aria-pressed="call.muted"
              :aria-label="t(call.muted ? 'stage.chat.call.unmute' : 'stage.chat.call.mute')"
              :title="t(call.muted ? 'stage.chat.call.unmute' : 'stage.chat.call.mute')"
              :class="[
                'mr-0.5 size-9 shrink-0 flex items-center justify-center rounded-full outline-none',
                'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-500',
                'transition-colors duration-150 motion-reduce:transition-none',
                call.muted
                  ? 'bg-neutral-700 text-white dark:bg-white/20 dark:text-white'
                  : 'text-neutral-500 hover:bg-neutral-900/8 dark:text-neutral-400 dark:hover:bg-white/10',
              ]"
              @click="call.toggleMuted()"
            >
              <span aria-hidden="true" :class="[call.muted ? 'i-mingcute:mic-off-line' : 'i-mingcute:mic-line', 'size-5']" />
            </BasicButton>
            <!-- The microphone stays mounted during a call, so a voice message that waits for the send button is kept. -->
            <ChatComposerVoiceInput
              ref="voiceInput"
              v-model="messageInput"
              variant="mobile-hold"
              :hidden="call.active"
              size="md"
              :class="['mr-0.5']"
              :surface="voiceSurface"
              :attachment-element="voiceAttachment"
              :session-id="activeSessionId"
              :reply-to-message-id="replyTarget?.message.id"
              @active-change="voiceCovering = $event"
              @recording-change="voiceRecording = $event"
              @pending-change="voicePending = $event"
              @sent="composer.markSentElsewhere()"
              @submit="handleSend"
              @configure="route => router.push(route)"
            />
          </div>
        </div>
        <div :class="['shrink-0 flex items-end']">
          <button
            v-if="showStopAction"
            data-testid="stop-speaking-button"
            :class="[
              'size-10 flex items-center justify-center rounded-full outline-none backdrop-blur-md',
              'border-2 border-solid border-neutral-200/60 bg-neutral-100/80',
              'text-lg text-neutral-500 transition-all duration-200 active:scale-95',
              'dark:border-neutral-700/60 dark:bg-neutral-950/80 dark:text-neutral-400',
              'hover:bg-primary-100/60 hover:text-primary-600 dark:hover:bg-primary-900/40 dark:hover:text-primary-300',
            ]"
            :title="t('stage.chat.actions.stop')"
            :aria-label="t('stage.chat.actions.stop')"
            @click="stopActiveResponse"
          >
            <div :class="['i-solar:stop-outline size-5']" />
          </button>
          <button
            v-else
            data-testid="mobile-send-button"
            :disabled="voiceRecording || !!pendingImages || (!hasSubmission && !voicePending)"
            :aria-label="t('stage.chat.actions.send')"
            :class="[
              'size-10 flex items-center justify-center rounded-full bg-primary-500 text-white outline-none',
              'transition-[background-color,opacity] duration-200 hover:bg-primary-600 disabled:opacity-40 motion-reduce:transition-none',
            ]"
            @click="handleSend"
          >
            <div :class="['i-mingcute:arrow-up-line size-5']" />
          </button>
        </div>
      </div>
    </div>
    <VoiceCallCapsule placement="below-header" />
    <div
      v-if="viewControlsEnabled"
      data-testid="view-controls-toolbar"
      :class="[
        'pointer-events-auto fixed inset-x-0 z-30',
        stageModelRenderer === 'live2d'
          ? 'pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]'
          : 'pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]',
        'bottom-[max(1rem,env(safe-area-inset-bottom))]',
      ]"
    >
      <ModelPlacementPanel
        v-if="stageModelRenderer === 'live2d'"
        v-model:scale="modelScale"
        v-model:position="modelPosition"
      />
      <ViewControls v-else variant="mobile-stage" />
    </div>
  </div>
</template>
