import type { SpeechInputAttemptState, TranscriptDocument, VoiceControllerOptions } from '@proj-airi/core-agent'

import { errorMessageFrom } from '@moeru/std'
import { VoiceController } from '@proj-airi/core-agent'
import { markRaw, onScopeDispose, shallowRef, watch } from 'vue'

import { useSettingsAudioDevice } from '../../stores/settings/audio-device'

export interface UseVoiceControllerOptions extends Omit<VoiceControllerOptions<AudioNode>, 'audio'> {
  /** Handles a failed speech input attempt with the original error object before display formatting. */
  onInputError?: (error: unknown) => void
}

/**
 * Binds controller observations to Vue.
 *
 * The controller subscribes to the selected microphone input. A device change moves future inputs and
 * plugin observations to the new input, and the old device closes once nothing subscribes to it.
 * The playback of the speech is a Web Audio graph, so output plugins can connect `AudioNode` consumers to it.
 */
export function useVoiceController(options: UseVoiceControllerOptions) {
  const { onInputError, ...controllerOptions } = options
  const devices = useSettingsAudioDevice()
  const state = shallowRef<SpeechInputAttemptState>()
  const snapshot = shallowRef<TranscriptDocument>()
  const error = shallowRef<string>()
  let inputId: string | undefined
  let stopState: (() => void) | undefined
  const errorObservers = new Set<() => void>()
  const controller = markRaw(new VoiceController<AudioNode>({ ...controllerOptions, audio: devices.input }))
  watch(() => devices.input, input => controller.replaceAudio(input), { flush: 'sync' })

  controller.onInput((attempt) => {
    inputId = attempt.id
    if (!onInputError)
      error.value = undefined
    snapshot.value = undefined

    stopState?.()
    stopState = attempt.subscribe((next) => {
      state.value = next
    })

    // Keep failure observation attached until settlement even after a newer input replaces the active UI state.
    let settled = false
    const observer: { stop?: () => void } = {}
    observer.stop = attempt.subscribe((next) => {
      if (next.phase !== 'settled')
        return
      settled = true
      observer.stop?.()
      if (observer.stop)
        errorObservers.delete(observer.stop)
      if (next.outcome.status !== 'failed')
        return
      if (onInputError)
        onInputError(next.outcome.error)
      else if (attempt.id === inputId)
        error.value = errorMessageFrom(next.outcome.error)
    })
    if (settled)
      observer.stop()
    else
      errorObservers.add(observer.stop)
  })

  // Each document version reaches the view. A document of a replaced input is ignored.
  controller.use({ name: 'vue-snapshot', setup(scope) {
    scope.onInput((input) => {
      input.watch((document) => {
        if (document.inputId === inputId)
          snapshot.value = document
      })
    })
    return undefined
  } })

  onScopeDispose(() => {
    stopState?.()
    for (const stop of errorObservers)
      stop()
    errorObservers.clear()
    void controller.close().catch(cause => console.error('Voice controller cleanup failed', cause))
  })

  return { controller, state, snapshot, error }
}
