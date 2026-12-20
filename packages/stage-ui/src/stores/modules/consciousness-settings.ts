import type { ChatReasoningChoice } from '@proj-airi/provider-inference'
import type {} from 'pinia-plugin-synced'

import { defineProfileSettingFamily, getProfileSettingValue, setProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

import * as v from 'valibot'

/** The request policies of the chat model, one setting for each policy, for example `consciousness.reasoning`. */
const consciousnessSettingKey = defineProfileSettingFamily('consciousness', { syncGroup: 'preferences' })

function loadEnabled(key: string) {
  const stored = getProfileSettingValue<boolean | string>(consciousnessSettingKey(key))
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

/**
 * The thinking of a model. A model without a choice of its own follows the Thinking switch, the setting for every
 * model that came before the levels.
 */
export function reasoningSettingOf(settings: { reasoning: boolean, reasoningLevels: ReasoningLevels }, provider: string, model: string): ReasoningSetting {
  return settings.reasoningLevels[provider]?.[model] ?? (settings.reasoning ? 'enabled' : 'disabled')
}

/**
 * Stores request policies for the consciousness module.
 *
 * Consciousness chat request preparation reads this state before inference.
 * Each provider maps the reasoning value to its own request fields.
 */
export const useConsciousnessSettingsStore = defineStore('consciousness-settings', () => {
  // Pinia owns live cross-window state. Only synchronized actions write the
  // durable value, so a follower cannot persist an uncommitted proposal.
  const reasoning = shallowRef(loadEnabled('reasoning'))
  const temperatureEnabled = shallowRef(loadEnabled('temperature-enabled'))
  const topPEnabled = shallowRef(loadEnabled('top-p-enabled'))
  const reasoningLevels = shallowRef(loadLevels())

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

  async function resetState() {
    await setReasoning(false)
    await setReasoningLevels({})
    await setTemperatureEnabled(false)
    await setTopPEnabled(false)
  }

  return {
    reasoning,
    reasoningLevels,
    temperatureEnabled,
    topPEnabled,
    setReasoning,
    setReasoningLevel,
    setReasoningLevels,
    setTemperatureEnabled,
    setTopPEnabled,
    resetState,
  }
}, {
  synced: {
    actions: ['resetState', 'setReasoning', 'setReasoningLevel', 'setReasoningLevels', 'setTemperatureEnabled', 'setTopPEnabled'],
    state: true,
  },
})
