import type { LipSyncAnalyzer } from '@proj-airi/model-driver-lipsync/runtime'
import type { Vowel } from '@proj-airi/model-driver-lipsync/shared'
import type { Ref } from 'vue'

import type { VowelSlot } from '../../constants/morphs'
import type { MorphController } from './morph'

import { observeLipSync } from '@proj-airi/model-driver-lipsync/runtime'
import { createVowelWeights, projectVowels, vowels } from '@proj-airi/model-driver-lipsync/shared'
import { watch } from 'vue'

const MMD_SLOT_BY_VOWEL: Record<Vowel, VowelSlot> = {
  a: 'vowelA',
  i: 'vowelI',
  u: 'vowelU',
  e: 'vowelE',
  o: 'vowelO',
}

/** Apply vowel weights after VMD animation updates the mouth morphs. */
export function useMMDLipSync(
  audioContext: Readonly<Ref<AudioContext | undefined>>,
  connectSpeech: Readonly<Ref<((node: AudioNode) => () => void) | undefined>>,
) {
  const weights = createVowelWeights()
  let analyzer: LipSyncAnalyzer | undefined
  let ownedMorphs: MorphController | undefined

  function clearMorphs() {
    if (!ownedMorphs)
      return

    for (const vowel of vowels)
      ownedMorphs.set(MMD_SLOT_BY_VOWEL[vowel], 0)
    ownedMorphs = undefined
  }

  watch([audioContext, connectSpeech], ([context, connect], _, onCleanup) => {
    if (!context || !connect)
      return

    const stop = observeLipSync(context, connect, (result) => {
      analyzer = result
    }, error => console.error('[stage-ui-mmd] Failed to start MMD lip sync.', error))

    onCleanup(() => {
      analyzer = undefined
      clearMorphs()
      stop()
    })
  }, { immediate: true })

  function update(morphs: MorphController | undefined, deltaSeconds = 0.016) {
    if (ownedMorphs !== morphs)
      clearMorphs()
    if (!morphs || !analyzer)
      return

    ownedMorphs = morphs
    projectVowels(analyzer.read(deltaSeconds), weights)
    for (const vowel of vowels)
      morphs.set(MMD_SLOT_BY_VOWEL[vowel], weights[vowel])
  }

  return { update }
}
