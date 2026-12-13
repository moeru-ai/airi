import type { VoiceCallEndReason, VoiceCallStartOutcome } from '../composables/use-analytics'

import { differenceInMilliseconds } from 'date-fns'
import { defineStore } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { useAnalytics } from '../composables/use-analytics'
import { useHearingStore } from './modules/hearing'
import { useSettingsAudioDevice } from './settings/audio-device'
import { useVoiceStore } from './voice'

/**
 * Why a call did not start.
 *
 * - `unconfigured`: Hearing has no transcription provider. The caller explains how to set one up.
 * - `microphone-off`: the microphone switch closes the microphone for every feature. The user turns it on in Hearing.
 * - `denied`: the microphone permission was refused. The audio device store keeps the reason.
 * - `busy`: the caller's `canStart` refused, for example because a composer recording is open.
 */
export type VoiceCallStartFailure = 'unconfigured' | 'microphone-off' | 'denied' | 'busy'

export interface VoiceCallStartOptions {
  /**
   * Whether the caller can start a call now. It is read before and after the permission prompt, because the user can
   * start a composer recording while the prompt is open, and a call would take over its microphone.
   * @default () => true
   */
  canStart?: () => boolean
}

function toAnalyticsStartOutcome(failure: VoiceCallStartFailure): VoiceCallStartOutcome {
  return failure === 'microphone-off' ? 'microphone_off' : failure
}

/**
 * Owns the voice call that a chat control starts and ends.
 *
 * The voice host owns listening, muting, and sending (`callActive`, `callMuted`). This store adds what the call UI
 * needs: when the call started.
 * Use it only in the window that owns the voice host, because it calls the voice store directly.
 */
export const useVoiceCallStore = defineStore('voice-call', () => {
  const voice = useVoiceStore()
  const hearing = useHearingStore()
  const devices = useSettingsAudioDevice()
  const { trackVoiceCallEnded, trackVoiceCallStarted } = useAnalytics()

  const startedAt = shallowRef<number>()
  let callProviderId = 'unknown'
  let pendingEndReason: VoiceCallEndReason | undefined

  const active = computed(() => voice.callActive)
  const muted = computed(() => voice.callMuted)

  function currentSttProviderId(): string {
    return hearing.activeTranscriptionProvider || 'unknown'
  }

  function finishCall(reason: VoiceCallEndReason) {
    if (!voice.callActive)
      return
    pendingEndReason = reason
    voice.endCall()
  }

  // The host can end a call by itself, for example when its scope is disposed. The UI state follows.
  watch(active, (value) => {
    if (value)
      return
    const start = startedAt.value
    startedAt.value = undefined
    const reason = pendingEndReason ?? 'disposed'
    pendingEndReason = undefined
    if (start !== undefined) {
      trackVoiceCallEnded({
        duration_ms: Math.max(0, differenceInMilliseconds(Date.now(), start)),
        end_reason: reason,
        stt_provider_id: callProviderId,
      })
    }
  })

  // Without a transcription provider, or with Hearing off, a call starts no input. Its controls would say that it
  // listens, so it ends.
  watch(() => hearing.configured, (configured) => {
    if (!configured)
      finishCall('unconfigured')
  })

  // The microphone switch closes the microphone for every feature. A call cannot listen then, so it ends.
  // The watcher is synchronous, like the one in the voice store, so the call ends before the microphone closes.
  watch(() => devices.off, (off) => {
    if (off)
      finishCall('microphone_off')
  }, { flush: 'sync' })

  function recordStartFailure(failure: VoiceCallStartFailure): VoiceCallStartFailure {
    trackVoiceCallStarted({
      outcome: toAnalyticsStartOutcome(failure),
      stt_provider_id: currentSttProviderId(),
    })
    return failure
  }

  /**
   * Starts a call. It must run from a user gesture, because it can ask for microphone permission.
   * Returns the failure reason, or `undefined` when the call runs. A call that already runs is kept.
   */
  async function start(options: VoiceCallStartOptions = {}): Promise<VoiceCallStartFailure | undefined> {
    const canStart = options.canStart ?? (() => true)
    if (voice.callActive)
      return undefined
    if (!hearing.configured)
      return recordStartFailure('unconfigured')
    if (devices.off)
      return recordStartFailure('microphone-off')
    if (!canStart())
      return recordStartFailure('busy')
    if (!await devices.askPermission())
      return recordStartFailure('denied')
    // The permission prompt can stay open for a while. The user can turn Hearing or the microphone off, start a call
    // from another control, or start a composer recording before it resolves, so these conditions are read again here.
    if (!hearing.configured)
      return recordStartFailure('unconfigured')
    if (devices.off)
      return recordStartFailure('microphone-off')
    if (voice.callActive)
      return undefined
    if (!canStart())
      return recordStartFailure('busy')

    callProviderId = currentSttProviderId()
    pendingEndReason = undefined
    startedAt.value = Date.now()
    voice.startCall()
    trackVoiceCallStarted({
      outcome: 'started',
      stt_provider_id: callProviderId,
    })
    return undefined
  }

  function hangUp() {
    finishCall('user_hangup')
  }

  function toggleMuted() {
    voice.setCallMuted(!voice.callMuted)
  }

  return { active, muted, startedAt, start, hangUp, toggleMuted }
})
