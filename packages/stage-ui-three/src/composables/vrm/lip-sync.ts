import type { VRMCore } from '@pixiv/three-vrm-core'
import type { LipSyncAnalyzer } from '@proj-airi/model-driver-lipsync/runtime'
import type { Vowel } from '@proj-airi/model-driver-lipsync/shared'
import type { Ref } from 'vue'

import { observeLipSync } from '@proj-airi/model-driver-lipsync/runtime'
import { createVowelWeights, projectVowels, vowels } from '@proj-airi/model-driver-lipsync/shared'
import { shallowRef, watch } from 'vue'

const VRM_EXPRESSION_BY_VOWEL: Record<Vowel, string> = {
  a: 'aa',
  i: 'ih',
  u: 'ou',
  e: 'ee',
  o: 'oh',
}

const SPEECH_ACTIVITY_THRESHOLD = 0.01

/** Apply vowel weights to VRM expressions while speech owns the mouth. */
export function useVRMLipSync(
  audioContext: Readonly<Ref<AudioContext | undefined>>,
  connectSpeech: Readonly<Ref<((node: AudioNode) => () => void) | undefined>>,
  speechActive: Readonly<Ref<boolean | undefined>>,
) {
  const isLipSyncActive = shallowRef(false)
  const weights = createVowelWeights()
  let analyzer: LipSyncAnalyzer | undefined
  let ownedExpressions: VRMCore['expressionManager']

  function releaseVisemes() {
    isLipSyncActive.value = false
    if (!ownedExpressions)
      return

    for (const vowel of vowels)
      ownedExpressions.setValue(VRM_EXPRESSION_BY_VOWEL[vowel], 0)
    ownedExpressions = undefined
  }

  watch([audioContext, connectSpeech], ([context, connect], _, onCleanup) => {
    if (!context || !connect)
      return

    const stop = observeLipSync(context, connect, (result) => {
      analyzer = result
    }, error => console.error('[stage-ui-three] Failed to start VRM lip sync.', error))

    onCleanup(() => {
      analyzer = undefined
      releaseVisemes()
      stop()
    })
  }, { immediate: true })

  watch(speechActive, (active) => {
    if (active === false) {
      analyzer?.reset()
      releaseVisemes()
    }
  }, { flush: 'sync' })

  function update(vrm?: Pick<VRMCore, 'expressionManager'>, deltaSeconds = 0.016) {
    const expressions = vrm?.expressionManager
    if (!expressions || speechActive.value === false) {
      releaseVisemes()
      return
    }

    const frame = analyzer?.read(deltaSeconds)
    if (!frame) {
      releaseVisemes()
      return
    }
    if (ownedExpressions !== expressions)
      releaseVisemes()
    ownedExpressions = expressions

    projectVowels(frame, weights)
    let hasActiveSignal = frame.closure > SPEECH_ACTIVITY_THRESHOLD || frame.voice > SPEECH_ACTIVITY_THRESHOLD
    for (const vowel of vowels) {
      const weight = weights[vowel]
      if (weight > SPEECH_ACTIVITY_THRESHOLD)
        hasActiveSignal = true
      expressions.setValue(VRM_EXPRESSION_BY_VOWEL[vowel], weight)
    }
    // Keep mouth ownership across mid-utterance closures and pauses once speech has started.
    isLipSyncActive.value = hasActiveSignal || (speechActive.value === true && isLipSyncActive.value)
  }

  return { isLipSyncActive, update }
}
