import type { EmotionPayload } from '../constants/emotions'
import type { CharacterAffect, MoodVector, RelationshipLevel } from '../types/affect'

import { errorMessageFrom } from '@moeru/std'
import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

import { affectRepo } from '../database/repos/affect.repo'
import { appendMilestone, applyEmotion, createAffect, decayMood, initialMood, relationshipLevelOf } from '../libs/affect'

/**
 * Emotional state that each character card keeps across reloads.
 *
 * IndexedDB keeps the records. After each change, the other windows read them again. The store is local-first: the
 * record shape follows `MemoryEntry` ownership, so a synced character memory model can adopt it later.
 */
export const useAffectStore = defineStore('affect', () => {
  const states = ref<Record<string, CharacterAffect>>({})
  const { data: changed, post } = useBroadcastChannel<string[], string[]>({ name: 'airi:affect' })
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

  /** Reads the records again after a change, and tells the other windows. */
  async function publish(personas: string[]) {
    await load()
    post(personas)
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

  /** Records one emotion observation of a character card at `now`. */
  async function observe(persona: string, emotion: EmotionPayload, now = Date.now()) {
    if (!persona)
      return undefined
    const next = await affectRepo.update(persona, current =>
      applyEmotion(current ?? createAffect(persona, now), emotion, now))
    await publish([persona])
    return next
  }

  /** Saves a milestone summary on a character card. An empty text changes nothing. */
  async function addMilestone(persona: string, text: string, now = Date.now()) {
    if (!persona || !text.trim())
      return undefined
    const next = await affectRepo.update(persona, current =>
      appendMilestone(current ?? createAffect(persona, now), text, now))
    await publish([persona])
    return next
  }

  function reload() {
    void load().catch(error => console.warn('[affect] Failed to read the records:', errorMessageFrom(error)))
  }
  watch(changed, reload)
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
