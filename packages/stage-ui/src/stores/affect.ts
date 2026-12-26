import type { EmotionPayload } from '../constants/emotions'
import type { CharacterAffect, MoodVector, RelationshipLevel } from '../types/affect'

import { errorMessageFrom } from '@moeru/std'
import { defineStore } from 'pinia'
import { onScopeDispose, ref } from 'vue'

import { affectRepo, onAffectChanged } from '../database/repos/affect.repo'
import { appendMilestone, applyEmotions, createAffect, decayMood, initialMood, relationshipLevelOf } from '../libs/affect'

/**
 * Emotional state that each character card keeps across reloads.
 *
 * IndexedDB keeps the records. After each change, the other windows read them again. The store is local-first: the
 * record shape follows `MemoryEntry` ownership, so a synced character memory model can adopt it later.
 */
export const useAffectStore = defineStore('affect', () => {
  const states = ref<Record<string, CharacterAffect>>({})
  let pendingLoad: Promise<void> = Promise.resolve()

  /** Reads the records again, after the reads that started before. */
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      const entries = await affectRepo.list()
      states.value = Object.fromEntries(entries.map(entry => [entry.persona, entry]))
    })
    return pendingLoad
  }

  /** Resolves after the first read and every read that started before the call. */
  function ready() {
    return pendingLoad.catch(() => {})
  }

  /** The stored state of a character card, or undefined before its first interaction. */
  function stateOf(persona: string) {
    return states.value[persona]
  }

  /** The current mood of a character card after decay to `now`. */
  function moodOf(persona: string, now = Date.now()): MoodVector {
    const state = states.value[persona]
    if (!state)
      return initialMood()
    const elapsed = state.lastInteractionAt > 0 ? Math.max(0, now - state.lastInteractionAt) : 0
    return decayMood(state.mood, elapsed)
  }

  /** The relationship level of a character card. */
  function relationshipOf(persona: string): RelationshipLevel {
    const state = states.value[persona]
    return state ? relationshipLevelOf(state) : 'stranger'
  }

  /** Records the emotion observations of one reply of a character card at `now`. */
  async function observe(persona: string, emotion: EmotionPayload | EmotionPayload[], now = Date.now()) {
    const emotions = Array.isArray(emotion) ? emotion : [emotion]
    if (!persona || emotions.length === 0)
      return undefined
    const next = await affectRepo.update(persona, current =>
      applyEmotions(current ?? createAffect(persona, now), emotions, now))
    await load()
    return next
  }

  /** Saves a milestone summary on a character card. An empty text changes nothing. */
  async function addMilestone(persona: string, text: string, now = Date.now()) {
    if (!persona || !text.trim())
      return undefined
    const next = await affectRepo.update(persona, current =>
      appendMilestone(current ?? createAffect(persona, now), text, now))
    await load()
    return next
  }

  function reload() {
    void load().catch(error => console.warn('[affect] Failed to read the records:', errorMessageFrom(error)))
  }
  onScopeDispose(onAffectChanged(reload))
  reload()

  return {
    states,
    ready,
    stateOf,
    moodOf,
    relationshipOf,
    observe,
    addMilestone,
  }
})
