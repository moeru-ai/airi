import type { LipSyncAnalyzer } from '@proj-airi/model-driver-lipsync/runtime'
import type { Ref } from 'vue'

import { observeLipSync } from '@proj-airi/model-driver-lipsync/runtime'
import { createLive2DMouthProjection, hasSpeechSignal } from '@proj-airi/model-driver-lipsync/shared'
import { watch } from 'vue'

/** Connects the playback tap and samples the two Cubism targets on the Pixi clock. */
export function useLive2DLipSync(
  audioContext: Readonly<Ref<AudioContext | undefined>>,
  connectSpeech: Readonly<Ref<((node: AudioNode) => () => void) | undefined>>,
  speechActive: Readonly<Ref<boolean>>,
) {
  const projectMouth = createLive2DMouthProjection()
  let analyzer: LipSyncAnalyzer | undefined
  let heardSpeech = false

  watch([audioContext, connectSpeech], ([context, connect], _, onCleanup) => {
    if (!context || !connect)
      return

    const stop = observeLipSync(context, connect, (result) => {
      analyzer = result
    }, error => console.error('[stage-ui-live2d] Failed to start Live2D lip sync.', error))

    onCleanup(() => {
      analyzer = undefined
      heardSpeech = false
      stop()
    })
  }, { immediate: true })

  watch(speechActive, (active) => {
    if (!active) {
      heardSpeech = false
      analyzer?.reset()
    }
  }, { flush: 'sync' })

  return (deltaSeconds: number) => {
    const frame = analyzer?.read(deltaSeconds)
    if (!frame)
      return undefined

    heardSpeech ||= hasSpeechSignal(frame)
    if (!heardSpeech)
      return undefined

    const mouth = projectMouth(frame)
    mouth.mouthOpen = Math.min(0.7, mouth.mouthOpen)
    return mouth
  }
}
