import { onScopeDispose, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useChatSessionStore } from '../stores/chat/session-store'
import { listensContinuously, useHearingStore } from '../stores/modules/hearing'
import { useSettingsAudioDevice } from '../stores/settings/audio-device'
import { useVoiceStore } from '../stores/voice'
import { useVoiceHold } from './voice-hold'

export interface VoiceListeningOptions {
  /**
   * Whether the Hearing input mode can listen outside a voice call. Small screens have no control for it, so they
   * turn it off, and only a call listens there.
   * @default () => true
   */
  continuous?: () => boolean
  /**
   * Called once when an HTTP 402 error pauses continuous listening or a voice call, so hosts without a global
   * `voice.error` toast watcher still display the pause explanation and resume instruction.
   */
  onPaymentPaused?: (message: string) => void
}

/**
 * Runs continuous listening on the voice host during a voice call, or while microphone input is on and the Hearing
 * input mode listens continuously.
 *
 * Each stage page that owns the voice host calls this once. It is the one place that decides whether voice activity
 * detection runs, so a new input mode changes this function and `listensContinuously`, not each app.
 * Scope disposal stops listening and ends a voice call. The page that listens also shows the call controls, so a call
 * that outlived it would listen again, without its controls, when the page comes back.
 */
export function useVoiceListening(options: VoiceListeningOptions = {}) {
  const voice = useVoiceStore()
  const devices = useSettingsAudioDevice()
  const hearing = useHearingStore()
  const continuous = options.continuous ?? (() => true)
  // The device store holds the microphone open only where the input mode can listen, so it reads the same decision.
  watch(continuous, (allowed) => {
    devices.continuousAllowed = allowed
  }, { immediate: true, flush: 'sync' })

  // The microphone switch closes the microphone for every feature, so a call does not listen while it is off.
  watch(() => hearing.enabled && !devices.off && (voice.callActive || (continuous() && devices.listening && listensContinuously(hearing.inputMode))), (listen) => {
    if (listen)
      voice.startListening()
    else
      void voice.stopListening()
  }, { immediate: true })
  if (options.onPaymentPaused) {
    const { t } = useI18n()
    watch(() => voice.paymentPaused, (paused) => {
      if (paused)
        options.onPaymentPaused?.(t('stage.chat.voice-composer.payment-paused'))
    })
  }
  onScopeDispose(() => {
    voice.endCall()
    void voice.stopListening()
  })
}

export interface VoicePushToTalkOptions {
  /** Called on a press while no Hearing provider is set up. The host explains how to set one up. */
  onUnconfigured?: () => void
}

/**
 * Begins a speech input on the voice host for each Push to Talk hold.
 *
 * Use it only in the window that owns the voice host, because it calls the voice store directly.
 * The hold is enabled while microphone input is on and the Hearing input mode is `push-to-talk`.
 * A press captures the active chat session, so the speech goes to that session even if the user switches sessions before release.
 */
export function useVoicePushToTalk(options: VoicePushToTalkOptions = {}) {
  const voice = useVoiceStore()
  const devices = useSettingsAudioDevice()
  const hearing = useHearingStore()
  const sessions = useChatSessionStore()

  return useVoiceHold({
    enabled: () => hearing.enabled && devices.listening && hearing.inputMode === 'push-to-talk',
    sessionId: () => sessions.activeSessionId,
    begin: (sessionId) => {
      if (!hearing.configured) {
        options.onUnconfigured?.()
        return undefined
      }
      return voice.beginManual(sessionId)
    },
  })
}
