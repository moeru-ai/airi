import type { VRMCore } from '@pixiv/three-vrm-core'
import type { LipSyncAnalyzer } from '@proj-airi/model-driver-lipsync/runtime'
import type { Vowel } from '@proj-airi/model-driver-lipsync/shared'
import type { Ref } from 'vue'

import { observeLipSync } from '@proj-airi/model-driver-lipsync/runtime'
import { VowelBlend, vowels } from '@proj-airi/model-driver-lipsync/shared'
import { shallowRef, watch } from 'vue'

const VRM_EXPRESSION_BY_VOWEL: Record<Vowel, string> = {
  a: 'aa',
  i: 'ih',
  u: 'ou',
  e: 'ee',
  o: 'oh',
}

/** Apply vowel weights to VRM expressions while speech owns the mouth. */
export function useVRMLipSync(
  audioContext: Readonly<Ref<AudioContext | undefined>>,
  connectSpeech: Readonly<Ref<((node: AudioNode) => () => void) | undefined>>,
  speechActive: Readonly<Ref<boolean | undefined>>,
) {
  const isLipSyncActive = shallowRef(false)
  const blend = new VowelBlend()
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
      blend.clear()
      stop()
    })
  }, { immediate: true })

  watch(speechActive, (active) => {
    if (!active)
      analyzer?.reset()
  }, { flush: 'sync' })

  function update(vrm?: Pick<VRMCore, 'expressionManager'>, deltaSeconds = 0.016) {
    const expressions = vrm?.expressionManager
    if (ownedExpressions !== expressions)
      releaseVisemes()
    if (!expressions) {
      blend.clear()
      return
    }

    const active = speechActive.value === true
    const strength = blend.update(active, active ? analyzer?.read(deltaSeconds) : undefined, deltaSeconds)
    if (strength === 0) {
      releaseVisemes()
      return
    }

    ownedExpressions = expressions
    for (const vowel of vowels)
      expressions.setValue(VRM_EXPRESSION_BY_VOWEL[vowel], blend.weights[vowel] * strength)
    isLipSyncActive.value = true
  }

  return { isLipSyncActive, update }
}
