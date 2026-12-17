import type { WakeWord } from '../libs/voice/wake-words'

import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed } from 'vue'

import { resolveWakeWords, validateWakeWords } from '../libs/voice/wake-words'
import { useAiriCardStore } from './modules/airi-card'

// The settings that this module reads and writes.
defineProfileSetting('wake-words', 'pronunciation-owners', { syncGroup: 'preferences' })

/** Cards without wake words share one immutable empty value across catalog updates. */
const EMPTY_WAKE_WORDS: readonly WakeWord[] = Object.freeze([])

/** Pronunciation choices belong to this device library. Card import and export never include these choices. */
export const useWakeWordsStore = defineStore('wake-words', () => {
  const cards = useAiriCardStore()
  const owners = useProfileSetting<Record<string, string>>('wake-words.pronunciation-owners', {})
  const catalog = computed(() => resolveWakeWords([...cards.cards].map(([characterId, card]) => ({ characterId, words: card.extensions.airi.wakeWords ?? EMPTY_WAKE_WORDS })), owners.value))

  function chooseOwner(key: string, characterId: string) {
    const conflict = catalog.value.conflicts.find(conflict => conflict.key === key)
    if (!conflict?.candidates.some(candidate => candidate.characterId === characterId))
      throw new Error('Character does not own this pronunciation')
    owners.value = { ...owners.value, [key]: characterId }
  }

  /** Keyword tools return conflicts as data. The character decides how to explain them to the user. */
  async function setWords(characterId: string, value: unknown, model: { id: string, vocabulary: ReadonlySet<string> }) {
    const card = cards.getCard(characterId)
    if (!card)
      throw new Error('Character is unavailable')
    const wakeWords = validateWakeWords(value, model)
    await cards.updateCard(characterId, { ...card, extensions: { ...card.extensions, airi: { ...card.extensions.airi, wakeWords } } })
    return { status: 'saved' as const, conflicts: catalog.value.conflicts.filter(conflict => conflict.candidates.some(candidate => candidate.characterId === characterId)) }
  }

  return { catalog, chooseOwner, setWords }
})
