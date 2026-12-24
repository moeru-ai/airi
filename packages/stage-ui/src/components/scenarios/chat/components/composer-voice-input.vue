<script lang="ts">
/**
 * What a tap on the composer microphone does.
 *
 * - `transcription`: dictation. A tap records, and a second tap puts the text into the composer, or sends it with Auto send.
 * - `walkie`: walkie-talkie. A tap turns the input into a hold-to-talk bar. Each hold dictates, and a release ends it.
 * - `audio`: voice message. A tap records, and a second tap sends the audio, or keeps it for the send button.
 */
</script>

<script setup lang="ts">
import type { ChatToolReference } from '../../../../types/chat'
import type { MobileVoiceHoldZone } from '../composables/mobile-voice-hold-gesture'
import type { VoiceComposerSend } from '../composables/use-voice-composer'

import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { BasicButton, DropdownMenu, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator, MenuSwitchItem, TransitionVertical } from '@proj-airi/ui'
import { onLongPress, useEventListener } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { DropdownMenuRadioGroup } from 'reka-ui'
import { computed, nextTick, onBeforeUnmount, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import MobileVoiceHoldOverlay from './mobile-voice-hold-overlay.vue'
import VoiceMessagePlayer from './voice-message-player.vue'
import VoiceWaveform from './voice-waveform.vue'

import { useHearingStore } from '../../../../stores/modules/hearing'
import { resolveMobileVoiceHoldZone } from '../composables/mobile-voice-hold-gesture'
import { useVoiceComposer } from '../composables/use-voice-composer'

export type ComposerVoiceMode = 'transcription' | 'walkie' | 'audio'
export type ComposerVoiceVariant = 'default' | 'mobile-hold'

// The control also teleports its bars into the host surface, so host classes go to the microphone wrapper.
defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  sessionId: string
  replyToMessageId?: string
  tools?: ChatToolReference[]
  /**
   * A positioned area next to the microphone, such as the text area of a touch composer or the status slot of a desktop
   * toolbar. The recording status and the walkie-talkie bar cover it. The microphone itself becomes the stop button or the
   * keyboard button, so it stays outside this area. The host can hide its content there while `activeChange` reports true.
   */
  surface: HTMLElement | null
  /**
   * A slot above the composer text, next to other attachments. A recorded voice message that waits to be sent shows there.
   * The host's send button sends it through `sendPending`.
   */
  attachmentElement: HTMLElement | null
  /**
   * `sm` is 32px for the desktop composer. `md` is 36px for touch.
   * @default 'sm'
   */
  size?: 'sm' | 'md'
  /**
   * Hides the microphone, for example during a voice call, which listens by itself. The control stays mounted, so an
   * open recording and a voice message that waits for the send button are kept, and `sendPending` still works.
   * @default false
   */
  hidden?: boolean
  /**
   * `default` keeps the three-mode menu used on desktop.
   * `mobile-hold` toggles directly into a WeChat-style hold-to-talk bar with a full-screen overlay for send, cancel, and transcribe.
   * @default 'default'
   */
  variant?: ComposerVoiceVariant
  /**
   * Releases shorter than this duration in `mobile-hold` mode discard accidental taps.
   * @default 300
   */
  minHoldMs?: number
}>(), { size: 'sm', hidden: false, variant: 'default', minHoldMs: 300 })

const emit = defineEmits<{
  /** The host started to send a voice message. */
  sent: []
  /** A recording bar or the walkie-talkie bar covers the input surface, or not any more. The host hides its text under it. */
  activeChange: [active: boolean]
  /**
   * A recording opened or closed. The host keeps its send button off while one is open, because the transcript is not in
   * the composer yet. The walkie-talkie bar can stay open between recordings, so this differs from `activeChange`.
   */
  recordingChange: [recording: boolean]
  /** Dictation finished with Auto send on. The host submits its composer, which now holds the transcript. */
  submit: []
  /**
   * The user asked for Hearing settings. The host opens this route in its own window or router.
   * Dictation without a transcription provider asks for the speech recognition page.
   */
  configure: [route: '/settings/modules/hearing' | '/settings/modules/hearing/transcriber']
  /** A recorded voice message waits to be sent, or not any more. The host enables its send button while one waits. */
  pendingChange: [pending: boolean]
}>()

const draft = defineModel<string>({ required: true })

/** A press this long opens the mode menu instead of acting on the mode. */
const MENU_PRESS_MS = 450
/** A hold that moves this far up cancels the walkie-talkie input when released. */
const WALKIE_CANCEL_DISTANCE_PX = 56
const MODES = ['transcription', 'walkie', 'audio'] as const satisfies readonly ComposerVoiceMode[]

const { t } = useI18n()

const modeLabels = {
  audio: () => t('stage.chat.voice-composer.audio'),
  transcription: () => t('stage.chat.voice-composer.transcription'),
  walkie: () => t('stage.chat.voice-composer.walkie'),
}
const storedMode = useProfileSetting<ComposerVoiceMode>(defineProfileSetting('chat', 'composer-voice-mode', { syncGroup: 'preferences' }), 'transcription')
/** A stored value from another release can be unknown. It falls back to dictation, which is the default. */
const mode = computed<ComposerVoiceMode>({
  get: () => (MODES as readonly string[]).includes(storedMode.value) ? storedMode.value : 'transcription',
  set: value => storedMode.value = value,
})
const { autoSendEnabled } = storeToRefs(useHearingStore())

const voice = useVoiceComposer({
  sessionId: () => props.sessionId,
  replyToMessageId: () => props.replyToMessageId,
  tools: () => props.tools,
  onTranscript: (text) => {
    draft.value = [draft.value.trimEnd(), text.trim()].filter(Boolean).join(' ')
  },
  onSent: () => emit('sent'),
  onError: message => toast.error(t('stage.chat.voice-composer.failed'), { description: message }),
})
const { phase, level, elapsed, pending } = voice
const recording = computed(() => phase.value !== 'idle')

/** The input surface shows the hold-to-talk bar instead of the text. */
const walkie = shallowRef(false)
/** The pointer that holds the walkie-talkie bar, where the hold started, and when it started. */
const hold = shallowRef<{ pointerId: number, startY: number, startedAt: number }>()
/** The hold moved far enough up that a release cancels it. */
const cancelling = shallowRef(false)
/** Active release target in `mobile-hold` overlay mode. */
const holdZone = shallowRef<MobileVoiceHoldZone>('send')
/** Keeps the overlay visible briefly after release on "To text" while parallel ASR settles. */
const transcribingHold = shallowRef(false)
const holdOverlay = useTemplateRef<InstanceType<typeof MobileVoiceHoldOverlay>>('holdOverlay')
const isMobileHold = computed(() => props.variant === 'mobile-hold')

/** A tap started this recording, so the recording bar with its stop button covers the surface. */
const tapRecording = computed(() => recording.value && !walkie.value)
const active = computed(() => recording.value || walkie.value)
watch(active, value => emit('activeChange', value))
watch(recording, value => emit('recordingChange', value))
onBeforeUnmount(() => {
  emit('activeChange', false)
  emit('recordingChange', false)
})

const menuOpen = shallowRef(false)
watch(recording, (value) => {
  if (value) {
    menuOpen.value = false
    return
  }
  if (hold.value) {
    hold.value = undefined
    cancelling.value = false
    holdZone.value = 'send'
  }
})

const modeIcons = {
  transcription: 'i-mingcute:mic-line',
  walkie: 'i-mingcute:voice-line',
  audio: 'i-mingcute:audio-tape-line',
} as const satisfies Record<ComposerVoiceMode, string>

function needsTranscriber(value: ComposerVoiceMode) {
  if (value === 'audio' || voice.transcriptionConfigured.value)
    return false
  toast(t('stage.chat.voice-composer.configure-title'), {
    description: t('stage.chat.voice-composer.configure-description'),
    action: { label: t('stage.chat.voice-composer.configure-action'), onClick: () => emit('configure', '/settings/modules/hearing/transcriber') },
  })
  return true
}

/**
 * Ends a dictation and, with Auto send, asks the host to send the composer.
 * The host learns that the recording closed through `recordingChange`. Its send guard reads that flag after this tick.
 */
async function finishDictation() {
  const outcome = await voice.finish()
  // Only new text is sent. A cancelled, empty, or failed dictation must not send text that was typed before it.
  if (outcome === 'inserted' && autoSendEnabled.value) {
    await nextTick()
    emit('submit')
  }
  return outcome
}

/** Triggering workflow: microphone tap -> act on the mode, or stop the recording that a tap started. */
async function tap() {
  if (isMobileHold.value) {
    walkie.value = true
    return
  }
  if (tapRecording.value) {
    if (voice.mode.value === 'audio')
      await voice.finish({ send: autoSendEnabled.value })
    else
      await finishDictation()
    return
  }
  if (needsTranscriber(mode.value))
    return
  if (mode.value === 'walkie') {
    walkie.value = true
    return
  }
  await voice.start(mode.value)
}

/** Triggering workflow: Escape, the bar cancel button, or a cancelled hold -> discard the recording. */
async function cancel() {
  hold.value = undefined
  cancelling.value = false
  holdZone.value = 'send'
  transcribingHold.value = false
  await voice.cancel()
}

function leaveWalkie() {
  void cancel()
  walkie.value = false
}

// A long press on the microphone opens the mode menu. The click that follows the press does not act on the mode.
const microphone = useTemplateRef<InstanceType<typeof BasicButton>>('microphone')
// A long press that ends away from the button produces no click, so each new press resets the flag.
let suppressClick = false
onLongPress(microphone, () => {
  if (recording.value || isMobileHold.value)
    return
  suppressClick = true
  menuOpen.value = true
}, { delay: MENU_PRESS_MS })
function click() {
  if (suppressClick) {
    suppressClick = false
    return
  }
  // In walkie-talkie mode the microphone is the keyboard button, which returns the surface to text.
  if (walkie.value) {
    leaveWalkie()
    return
  }
  void tap()
}

/** Triggering workflow: walkie-talkie bar pointerdown -> capture the pointer -> record until the release. */
function holdStart(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || recording.value)
    return
  const target = event.currentTarget
  if (target instanceof HTMLElement) {
    try {
      target.setPointerCapture(event.pointerId)
    }
    catch {}
  }
  hold.value = { pointerId: event.pointerId, startY: event.clientY, startedAt: Date.now() }
  cancelling.value = false
  holdZone.value = 'send'
  void voice.start(isMobileHold.value ? 'audio' : 'transcription')
}

function holdMove(event: PointerEvent) {
  if (event.pointerId !== hold.value?.pointerId)
    return
  if (isMobileHold.value) {
    const rects = holdOverlay.value?.getActionRects()
    const nextZone = resolveMobileVoiceHoldZone({
      clientX: event.clientX,
      clientY: event.clientY,
      startY: hold.value.startY,
      viewportWidth: window.innerWidth,
      cancelRect: rects?.cancel,
      transcribeRect: rects?.transcribe,
      currentZone: holdZone.value,
    })
    if (nextZone !== holdZone.value) {
      holdZone.value = nextZone
      try {
        navigator.vibrate?.(10)
      }
      catch {}
    }
    cancelling.value = nextZone === 'cancel'
    return
  }
  cancelling.value = hold.value.startY - event.clientY > WALKIE_CANCEL_DISTANCE_PX
}

/**
 * Triggering workflow: the hold ends -> send, transcribe to text, or cancel.
 * In `mobile-hold` mode, releasing in the bottom arc sends the voice message with automatic parallel ASR.
 * Sliding to Cancel discards it, and sliding to To text converts the same recording into composer text.
 */
async function releaseHold() {
  const currentHold = hold.value
  const cancelled = cancelling.value
  const zone = holdZone.value
  hold.value = undefined
  cancelling.value = false

  if (isMobileHold.value) {
    if (zone === 'cancel') {
      holdZone.value = 'send'
      await voice.cancel()
      return
    }

    const tooShort = currentHold && currentHold.pointerId !== KEYBOARD_HOLD && (Date.now() - currentHold.startedAt < props.minHoldMs)
    if (tooShort || phase.value === 'starting') {
      holdZone.value = 'send'
      const shouldNotify = Boolean(tooShort && phase.value !== 'idle')
      await voice.cancel()
      if (shouldNotify)
        toast(t('stage.chat.voice-composer.hold-too-short'))
      return
    }

    if (zone === 'transcribe') {
      if (!voice.transcriptionConfigured.value) {
        holdZone.value = 'send'
        await voice.cancel()
        needsTranscriber('transcription')
        return
      }
      transcribingHold.value = true
      try {
        const outcome = await voice.finishAsText()
        if (outcome === 'inserted')
          walkie.value = false
        else if (outcome === 'empty')
          toast.error(t('stage.chat.voice-composer.failed'), { description: t('stage.chat.voice-message.no-speech') })
      }
      finally {
        if (transcribingHold.value) {
          transcribingHold.value = false
          holdZone.value = 'send'
        }
      }
      return
    }

    holdZone.value = 'send'
    await voice.finish({ send: true })
    return
  }

  if (cancelled) {
    await voice.cancel()
    return
  }
  const outcome = await finishDictation()
  if (outcome === 'inserted' && !autoSendEnabled.value)
    walkie.value = false
}

function holdEnd(event: PointerEvent) {
  if (event.pointerId === hold.value?.pointerId)
    void releaseHold()
}

/** Keyboard holds use this pointer ID, so a pointer release cannot end them. */
const KEYBOARD_HOLD = -1

// Keyboard users hold Space or Enter on the focused walkie-talkie bar.
function holdKeyDown(event: KeyboardEvent) {
  if (isMobileHold.value && hold.value?.pointerId === KEYBOARD_HOLD) {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      holdZone.value = 'cancel'
      cancelling.value = true
      return
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      holdZone.value = 'transcribe'
      cancelling.value = false
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      holdZone.value = 'send'
      cancelling.value = false
      return
    }
  }
  if ((event.key !== ' ' && event.key !== 'Enter') || event.repeat || recording.value)
    return
  event.preventDefault()
  hold.value = { pointerId: KEYBOARD_HOLD, startY: 0, startedAt: Date.now() }
  holdZone.value = 'send'
  cancelling.value = false
  void voice.start(isMobileHold.value ? 'audio' : 'transcription')
}
function holdKeyUp(event: KeyboardEvent) {
  if ((event.key !== ' ' && event.key !== 'Enter') || hold.value?.pointerId !== KEYBOARD_HOLD)
    return
  event.preventDefault()
  void releaseHold()
}

watch(mode, () => {
  if (walkie.value)
    leaveWalkie()
})

// A hidden control shows no microphone, so the hold-to-talk bar that it teleported into the host surface must go too.
// Otherwise the bar would cover the text field, for example during a voice call. An open recording is kept.
watch(() => props.hidden, (hidden) => {
  if (hidden && walkie.value && !recording.value)
    walkie.value = false
})

const root = useTemplateRef<HTMLElement>('root')
useEventListener(window, 'keydown', (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || event.isComposing || !active.value)
    return
  // A composer in inert content, for example the hidden level of a chat panel, is not on screen.
  if (root.value?.closest('[inert]'))
    return
  if (walkie.value && !recording.value)
    walkie.value = false
  else
    void cancel()
})

/** The newest pending voice message. Older ones stay pending until this one is sent or discarded. */
const pendingMessage = computed(() => pending.value.at(-1))
watch(() => !!pendingMessage.value, value => emit('pendingChange', value), { immediate: true })

/**
 * Sends the waiting voice message with the composer text in one user message.
 * `none` means that no voice message waits, so the host sends its composer as usual.
 * The host clears its text only on `sent`. On `failed` the text and the recording stay for a retry.
 * `recipeId` is the recipe that the owner picked in the `/` menu for the code word of the text.
 */
async function sendPending(text: string, recipeId?: string): Promise<'none' | VoiceComposerSend> {
  const message = pendingMessage.value
  if (!message)
    return 'none'
  return voice.send(message.id, text, recipeId)
}

defineExpose({ sendPending })

/** The microphone acts on the mode while idle, stops a tap recording, and returns to the keyboard from walkie-talkie. */
const buttonLabel = computed(() => {
  if (tapRecording.value)
    return autoSendEnabled.value ? t('stage.chat.voice-composer.stop-send') : t('stage.chat.voice-composer.stop')
  if (walkie.value)
    return t('stage.chat.voice-composer.keyboard')
  if (isMobileHold.value)
    return t('stage.chat.voice-composer.hold-to-talk')
  return modeLabels[mode.value]()
})
const buttonIcon = computed(() => {
  if (tapRecording.value)
    return phase.value === 'recording' ? 'i-mingcute:stop-fill' : 'i-svg-spinners:ring-resize'
  if (walkie.value)
    return 'i-mingcute:keyboard-line'
  if (isMobileHold.value)
    return 'i-mingcute:mic-line'
  return modeIcons[mode.value]
})
const walkieLabel = computed(() => {
  if (!hold.value)
    return t('stage.chat.voice-composer.hold-to-talk')
  if (isMobileHold.value) {
    if (holdZone.value === 'cancel')
      return t('stage.chat.voice-composer.release-to-cancel')
    if (holdZone.value === 'transcribe')
      return t('stage.chat.voice-composer.release-to-transcribe')
    return t('stage.chat.voice-composer.release-to-send')
  }
  if (cancelling.value)
    return t('stage.chat.voice-composer.release-to-cancel')
  return autoSendEnabled.value ? t('stage.chat.voice-composer.release-to-send') : t('stage.chat.voice-composer.release-to-insert')
})

const sizeClass = computed(() => props.size === 'md' ? 'size-9' : 'size-8')
const roundButtonClasses = computed(() => [
  sizeClass.value,
  'shrink-0 flex items-center justify-center rounded-full outline-none',
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-500',
  'transition-colors duration-150 motion-reduce:transition-none',
])
/**
 * The stop button is smaller than the microphone and sits centered in the same slot, so the field keeps its height and
 * the button keeps its place. A soft neutral surface marks it as the active control without a loud color.
 */
const stopButtonClasses = computed(() => [
  props.size === 'md' ? 'size-7' : 'size-6',
  'shrink-0 flex items-center justify-center rounded-full outline-none',
  'bg-neutral-700 text-white hover:bg-neutral-600 dark:bg-white/20 dark:text-white dark:hover:bg-white/30',
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-500',
  'transition-colors duration-150 motion-reduce:transition-none',
])
const quietButtonClasses = computed(() => [
  ...roundButtonClasses.value,
  'text-neutral-500 hover:bg-neutral-900/8 dark:text-neutral-400 dark:hover:bg-white/10',
])
</script>

<template>
  <!-- The slot keeps the size of the microphone, so the smaller stop button stays centered in the same place. -->
  <div v-show="!props.hidden" ref="root" v-bind="$attrs" :class="['relative shrink-0 flex items-center justify-center', sizeClass]">
    <BasicButton
      ref="microphone"
      size="unset"
      type="button"
      data-testid="composer-voice-button"
      :data-mode="isMobileHold ? 'mobile-hold' : mode"
      :data-state="tapRecording ? 'recording' : walkie ? 'walkie' : 'idle'"
      :disabled="!voice.available.value || (tapRecording && phase !== 'recording') || !!hold || transcribingHold"
      :aria-label="buttonLabel"
      :title="active || isMobileHold ? buttonLabel : `${buttonLabel} · ${t('stage.chat.voice-composer.mode-hint')}`"
      :aria-haspopup="isMobileHold ? undefined : 'menu'"
      :aria-expanded="isMobileHold ? undefined : menuOpen"
      :class="[
        tapRecording ? stopButtonClasses : quietButtonClasses,
        'touch-none select-none [-webkit-touch-callout:none]',
        !tapRecording && 'hover:text-primary-600 dark:hover:text-primary-300',
      ]"
      @pointerdown="suppressClick = false"
      @click="click"
      @contextmenu.prevent="!isMobileHold && (menuOpen = true)"
      @keydown.up.prevent="!isMobileHold && (menuOpen = true)"
    >
      <span :class="[buttonIcon, tapRecording ? 'size-3' : 'size-5']" aria-hidden="true" />
    </BasicButton>
    <DropdownMenu v-if="!isMobileHold" v-model:open="menuOpen" :modal="false" side="top" align="end" variant="blurry" :content-class="['min-w-[240px]']">
      <template #trigger>
        <!-- The menu anchors to the microphone. The button keeps its tap for recording, so this anchor takes no pointer input. -->
        <span aria-hidden="true" tabindex="-1" :class="['pointer-events-none absolute inset-0']" />
      </template>
      <MenuLabel>{{ t('stage.chat.voice-composer.mode') }}</MenuLabel>
      <DropdownMenuRadioGroup v-model="mode">
        <MenuRadioItem v-for="item in MODES" :key="item" :value="item" :data-testid="`composer-voice-mode-${item}`">
          <span :class="[modeIcons[item], 'size-4 shrink-0']" />
          <span :class="['flex-1']">{{ modeLabels[item]() }}</span>
        </MenuRadioItem>
      </DropdownMenuRadioGroup>
      <MenuSeparator />
      <MenuSwitchItem v-model="autoSendEnabled" data-testid="composer-voice-auto-send">
        {{ t('stage.chat.voice-composer.auto-send') }}
      </MenuSwitchItem>
      <MenuSeparator />
      <MenuItem @select="emit('configure', '/settings/modules/hearing')">
        <span :class="['flex-1']">{{ t('stage.chat.voice-composer.hearing-settings') }}</span>
        <span :class="['i-mingcute:right-line size-4 shrink-0 opacity-60']" />
      </MenuItem>
    </DropdownMenu>
  </div>

  <Teleport v-if="surface" :to="surface">
    <!-- A tap recording: the waveform fills the area up to the microphone, which is now the red stop button. -->
    <div
      v-if="tapRecording"
      data-testid="composer-voice-recording"
      role="status"
      :aria-label="phase === 'processing' ? t('stage.chat.voice-composer.processing') : voice.mode.value === 'audio' ? t('stage.chat.voice-composer.recording') : t('stage.chat.voice-composer.listening')"
      :data-phase="phase"
      :class="['absolute inset-0 z-10 flex items-center gap-2 pl-1 pr-1.5', 'text-neutral-500 dark:text-neutral-400', 'animate-fadeIn motion-reduce:animate-none']"
    >
      <BasicButton
        size="unset"
        type="button"
        data-testid="composer-voice-cancel"
        :aria-label="t('stage.chat.voice-composer.cancel')"
        :title="t('stage.chat.voice-composer.cancel')"
        :class="quietButtonClasses"
        @click="cancel"
      >
        <span :class="['i-mingcute:close-line size-4.5']" aria-hidden="true" />
      </BasicButton>
      <span v-if="phase === 'processing'" :class="['min-w-0 flex-1 truncate text-xs text-neutral-500 dark:text-neutral-400']">
        {{ t('stage.chat.voice-composer.processing') }}
      </span>
      <!-- The waveform takes the text color of the bar, so it matches the cancel button and the time. -->
      <VoiceWaveform v-else :level="level" :active="phase === 'recording'" :class="['text-current']" />
      <span data-testid="composer-voice-time" :class="['shrink-0 text-xs tabular-nums']">{{ elapsed }}</span>
    </div>
    <!-- Walkie-talkie: the whole area is the hold area. The microphone is now the keyboard button. -->
    <button
      v-else-if="walkie"
      type="button"
      data-testid="composer-voice-hold"
      :data-holding="!!hold"
      :data-cancelling="cancelling"
      :aria-label="walkieLabel"
      :class="[
        'absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-[inherit] px-3',
        'touch-none select-none outline-none [-webkit-touch-callout:none]',
        'text-sm font-medium transition-colors duration-150 motion-reduce:transition-none',
        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-500',
        !hold && 'text-neutral-600 hover:bg-neutral-900/5 dark:text-neutral-300 dark:hover:bg-white/5',
        hold && !cancelling && 'bg-primary-500/15 text-primary-700 dark:text-primary-200',
        cancelling && 'bg-red-500/15 text-red-600 dark:text-red-300',
      ]"
      @pointerdown="holdStart"
      @pointermove="holdMove"
      @pointerup="holdEnd"
      @pointercancel="cancel"
      @contextmenu.prevent
      @keydown="holdKeyDown"
      @keyup="holdKeyUp"
    >
      <VoiceWaveform v-if="hold && phase === 'recording' && !isMobileHold" :level="level" :active="true" :class="['max-w-24 text-current']" />
      <span v-else-if="hold && !isMobileHold" :class="['i-svg-spinners:ring-resize size-4 shrink-0']" aria-hidden="true" />
      <span :class="['truncate']">{{ walkieLabel }}</span>
    </button>
  </Teleport>
  <MobileVoiceHoldOverlay
    v-if="isMobileHold"
    ref="holdOverlay"
    :open="!!hold || transcribingHold"
    :zone="holdZone"
    :phase="phase"
    :level="level"
    :elapsed="elapsed"
    :transcript="voice.transcript.value"
    :transcription-configured="voice.transcriptionConfigured.value"
    @cancel="cancel"
  />
  <!-- A recorded voice message that waits for the host's send button: Auto send was off, or the send failed. -->
  <Teleport v-if="attachmentElement" :to="attachmentElement">
    <TransitionVertical>
      <div v-if="pendingMessage" :class="['pt-2']">
        <VoiceMessagePlayer
          data-testid="composer-voice-pending"
          :audio="pendingMessage.audio"
          :class="[pendingMessage.error && 'ring-1 ring-red-500/60']"
        >
          <template #actions>
            <span v-if="pendingMessage.error" role="alert" :title="pendingMessage.error" :class="['i-mingcute:warning-line size-4 shrink-0 text-red-500']" />
            <BasicButton
              size="unset"
              type="button"
              data-testid="composer-voice-pending-discard"
              :aria-label="t('stage.chat.voice-composer.discard')"
              :title="t('stage.chat.voice-composer.discard')"
              :class="quietButtonClasses"
              @click="voice.discard(pendingMessage.id)"
            >
              <span :class="['i-mingcute:close-line size-4.5']" aria-hidden="true" />
            </BasicButton>
          </template>
        </VoiceMessagePlayer>
      </div>
    </TransitionVertical>
  </Teleport>
</template>
