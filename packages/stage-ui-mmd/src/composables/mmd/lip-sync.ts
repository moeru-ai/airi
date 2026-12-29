import type { LipSyncAnalyzer } from '@proj-airi/model-driver-lipsync/runtime'
import type { Vowel } from '@proj-airi/model-driver-lipsync/shared'
import type { Ref } from 'vue'

import type { VowelSlot } from '../../constants/morphs'
import type { MorphController } from './morph'

import { observeLipSync } from '@proj-airi/model-driver-lipsync/runtime'
import { neutralVowelWeights, VowelBlend, vowels } from '@proj-airi/model-driver-lipsync/shared'
import { watch } from 'vue'

const MMD_SLOT_BY_VOWEL: Record<Vowel, VowelSlot> = {
  a: 'vowelA',
  i: 'vowelI',
  u: 'vowelU',
  e: 'vowelE',
  o: 'vowelO',
}

/** Restore the base before VMD and emotions advance, then apply the speech layer. */
export function useMMDLipSync(
  audioContext: Readonly<Ref<AudioContext | undefined>>,
  connectSpeech: Readonly<Ref<((node: AudioNode) => () => void) | undefined>>,
  speechActive: Readonly<Ref<boolean>>,
) {
  const blend = new VowelBlend()
  const baseWeights = { ...neutralVowelWeights }
  let analyzer: LipSyncAnalyzer | undefined
  let ownedMorphs: MorphController | undefined

  // VMD does not write every morph every frame. Restore the weights we covered
  // before VMD and emotions advance, so the previous speech pose cannot become the base.
  function restoreBase() {
    if (!ownedMorphs)
      return

    for (const vowel of vowels)
      ownedMorphs.set(MMD_SLOT_BY_VOWEL[vowel], baseWeights[vowel])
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
      restoreBase()
      blend.clear()
      stop()
    })
  }, { immediate: true })

  watch(speechActive, (active) => {
    if (!active)
      analyzer?.reset()
  }, { flush: 'sync' })

  function update(morphs: MorphController | undefined, deltaSeconds: number) {
    if (!morphs)
      return

    const active = speechActive.value
    const strength = blend.update(active, active ? analyzer?.read(deltaSeconds) : undefined, deltaSeconds)
    if (strength === 0)
      return

    ownedMorphs = morphs
    for (const vowel of vowels)
      baseWeights[vowel] = morphs.get(MMD_SLOT_BY_VOWEL[vowel])

    for (const vowel of vowels) {
      const base = baseWeights[vowel]
      morphs.set(MMD_SLOT_BY_VOWEL[vowel], base * (1 - strength) + blend.weights[vowel] * strength)
    }
  }

  return { restoreBase, update }
}
