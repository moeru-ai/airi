import type { ChatReasoningChoice } from '@proj-airi/provider-inference'
import type {} from 'pinia-plugin-synced'

import { defineProfileSettingFamily, getProfileSettingValue, setProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

import * as v from 'valibot'

/** The request policies of the chat model, one setting for each policy, for example `consciousness.reasoning`. */
const consciousnessSettingKey = defineProfileSettingFamily('consciousness', { syncGroup: 'preferences' })

function loadEnabled(key: string, defaultValue = false) {
  const stored = getProfileSettingValue<boolean | string>(consciousnessSettingKey(key))
  if (stored === undefined)
    return defaultValue

  return stored === true || stored === 'true'
}

function persistEnabled(key: string, value: boolean) {
  setProfileSettingValue(consciousnessSettingKey(key), value)
}

/**
 * The thinking of one model. `default` names no choice, so the model and the settings of its provider decide. The
 * provider replaces a choice that the model does not have. See `resolveReasoning` of `@proj-airi/provider-inference`.
 */
export type ReasoningSetting = 'default' | ChatReasoningChoice

/** The thinking that the owner chose for each model, by provider and then by model. */
export const reasoningLevelsSchema = v.record(v.string(), v.record(v.string(), v.string()))

export type ReasoningLevels = v.InferOutput<typeof reasoningLevelsSchema>

function loadLevels(): ReasoningLevels {
  const stored = v.safeParse(reasoningLevelsSchema, getProfileSettingValue(consciousnessSettingKey('reasoning-levels')))
  return stored.success ? stored.output : {}
}

/** The Thinking switch stays the fallback, so an installation from before the levels keeps its requests. */
export function reasoningSettingOf(settings: { reasoning: boolean, reasoningLevels: ReasoningLevels }, provider: string, model: string): ReasoningSetting {
  return settings.reasoningLevels[provider]?.[model] ?? (settings.reasoning ? 'enabled' : 'disabled')
}

/**
 * Stores request policies for the consciousness module.
 *
 * Consciousness chat request preparation reads this state before inference.
 * Each provider maps the reasoning value to its own request fields.
 * The chat store reads `titleGeneration` after each reply.
 */
export const useConsciousnessSettingsStore = defineStore('consciousness-settings', () => {
  // Pinia owns live cross-window state. Only synchronized actions write the
  // durable value, so a follower cannot persist an uncommitted proposal.
  const reasoning = shallowRef(loadEnabled('reasoning'))
  const temperatureEnabled = shallowRef(loadEnabled('temperature-enabled'))
  const topPEnabled = shallowRef(loadEnabled('top-p-enabled'))
  const reasoningLevels = shallowRef(loadLevels())
  /** Whether the chat store asks the chat model for a title after the first reply of a conversation without one. */
  const titleGeneration = shallowRef(loadEnabled('title-generation', true))

  async function setReasoning(value: boolean) {
    reasoning.value = value
    persistEnabled('reasoning', value)
  }

  /** Sets the thinking of one model. The leader merges it, so a change in another window stays. */
  async function setReasoningLevel(provider: string, model: string, value: ReasoningSetting) {
    await setReasoningLevels({ ...reasoningLevels.value, [provider]: { ...reasoningLevels.value[provider], [model]: value } })
  }

  async function setReasoningLevels(value: ReasoningLevels) {
    reasoningLevels.value = value
    setProfileSettingValue(consciousnessSettingKey('reasoning-levels'), value)
  }

  async function setTemperatureEnabled(value: boolean) {
    temperatureEnabled.value = value
    persistEnabled('temperature-enabled', value)
  }

  async function setTopPEnabled(value: boolean) {
    topPEnabled.value = value
    persistEnabled('top-p-enabled', value)
  }

  async function setTitleGeneration(value: boolean) {
    titleGeneration.value = value
    persistEnabled('title-generation', value)
  }

  async function resetState() {
    await setReasoning(false)
    await setReasoningLevels({})
    await setTemperatureEnabled(false)
    await setTopPEnabled(false)
    await setTitleGeneration(true)
  }

  return {
    reasoning,
    reasoningLevels,
    temperatureEnabled,
    topPEnabled,
    titleGeneration,
    setReasoning,
    setReasoningLevel,
    setReasoningLevels,
    setTemperatureEnabled,
    setTopPEnabled,
    setTitleGeneration,
    resetState,
  }
}, {
  synced: {
    actions: ['resetState', 'setReasoning', 'setReasoningLevel', 'setReasoningLevels', 'setTemperatureEnabled', 'setTopPEnabled', 'setTitleGeneration'],
    state: true,
  },
})
