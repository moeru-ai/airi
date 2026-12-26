import type { AiriCard } from '../modules/airi-card'

import { defineStore, getActivePinia } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { useAiriCardStore } from '../modules/airi-card'

/**
 * Window-local character selection.
 *
 * This store is intentionally unsynchronized so each window can browse and chat
 * with its own character without moving other windows or changing the desktop
 * stage character (`useAiriCardStore().activeCardId`).
 */
export const useWindowCharacterStore = defineStore('window-character', () => {
  const pinia = getActivePinia()
  const cardStore = useAiriCardStore(pinia)

  /**
   * Explicit character chosen by this window. Empty until this window selects a
   * character or conversation, in which case it seeds from the stage character.
   */
  const selectedCharacterId = shallowRef('')

  function isCharacterSelectable(id: string) {
    if (!id)
      return false
    if (cardStore.cards.has(id))
      return true
    // Before cards finish hydrating on startup, honor the persisted id so the
    // chat list renders immediately without flashing empty.
    return !cardStore.ready && cardStore.cards.size === 0
  }

  /** Effective character currently open in this window. */
  const windowCharacterId = computed(() => {
    const selected = selectedCharacterId.value
    if (isCharacterSelectable(selected))
      return selected

    const stageCharacterId = cardStore.activeCardId
    if (isCharacterSelectable(stageCharacterId))
      return stageCharacterId

    return ''
  })

  const windowCharacter = computed<AiriCard | undefined>(() => {
    const id = windowCharacterId.value
    return id ? cardStore.cards.get(id) : undefined
  })

  function selectWindowCharacter(characterId: string) {
    if (!characterId) {
      selectedCharacterId.value = ''
      return
    }
    if (!cardStore.cards.has(characterId))
      return
    selectedCharacterId.value = characterId
  }

  function resetWindowCharacter() {
    selectedCharacterId.value = ''
  }

  // Repair locally when the character open in this window is deleted.
  watch(() => cardStore.cards, (cards) => {
    if (selectedCharacterId.value && !cards.has(selectedCharacterId.value))
      selectedCharacterId.value = ''
  })

  return {
    selectedCharacterId,
    windowCharacterId,
    windowCharacter,
    selectWindowCharacter,
    resetWindowCharacter,
  }
})
