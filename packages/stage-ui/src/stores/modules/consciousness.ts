import type { ChatReasoningChoice } from '@proj-airi/provider-inference'
import type {} from 'pinia-plugin-synced'

import { resolveReasoning } from '@proj-airi/provider-inference'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { refManualReset } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, watch } from 'vue'

import { useProviderConfigStore } from '../providers/config'
import { useProviderStore } from '../providers/provider'
import { reasoningSettingOf, useConsciousnessSettingsStore } from './consciousness-settings'

// The settings that this module reads and writes.
defineProfileSetting('consciousness', 'active-provider', { syncGroup: 'preferences' })
defineProfileSetting('consciousness', 'active-model', { syncGroup: 'preferences' })
defineProfileSetting('consciousness', 'active-custom-model', { syncGroup: 'preferences' })
defineProfileSetting('consciousness', 'active-temperature', { syncGroup: 'preferences' })
defineProfileSetting('consciousness', 'active-top-p', { syncGroup: 'preferences' })

/** The thinking of one provider and model. The settings page lists it, and each chat request of the model carries it. */
export interface ReasoningSelection {
  /** The choices of the model, from the least to the most thinking. A model without controls has none. */
  choices: readonly ChatReasoningChoice[]
  /** What a request without a choice gets, from the model or from the provider settings. Undefined when neither tells. */
  default?: ChatReasoningChoice
  /** The saved choice as the model takes it. Undefined when the model or the provider decides. */
  requested?: ChatReasoningChoice
}

/** The thinking of a provider or a model without controls. */
const NO_REASONING: ReasoningSelection = Object.freeze({ choices: [] })

export const useConsciousnessStore = defineStore('consciousness', () => {
  const providersStore = useProviderStore()
  const providerConfigStore = useProviderConfigStore()
  const settingsStore = useConsciousnessSettingsStore()

  // Pinia synchronization owns live cross-window state. localStorage remains
  // durable persistence, but storage events must not reflect state back into
  // the store and publish another synchronized snapshot.
  const persistenceOptions = { listenToChanges: false }

  // State
  const activeProvider = useProfileSetting<string>('consciousness.active-provider', '', persistenceOptions)
  const activeModel = useProfileSetting<string>('consciousness.active-model', '', persistenceOptions)
  const activeCustomModelName = useProfileSetting<string>('consciousness.active-custom-model', '', persistenceOptions)
  const expandedDescriptions = refManualReset<Record<string, boolean>>(() => ({}))
  const modelSearchQuery = refManualReset<string>('')

  // Computed properties
  /** Whether the settings show the models of the provider as a list. Without a list, the user types the model name. */
  const supportsModelListing = computed(() => {
    const state = providersStore.providerRuntimeState[activeProvider.value]
    const listsNone = state?.modelStatus === 'ready' && state.models.length === 0
      && providersStore.findProviderDefinition(activeProvider.value)?.modelListOptional
    return !listsNone && providersStore.supportsModelListing(activeProvider.value)
  })

  const providerModels = computed(() => {
    return providersStore.getModelsForProvider(activeProvider.value)
  })

  function isOpenRouterProvider(provider: string) {
    return providersStore.findProviderDefinition(provider)?.id === 'openrouter-ai'
  }

  const activeModelRequiresReasoning = computed(() => {
    return isOpenRouterProvider(activeProvider.value)
      && providerModels.value.find(model => model.id === activeModel.value)?.reasoning?.mandatory === true
  })

  const activeModelUsesProviderReasoningDefault = computed(() => {
    return isOpenRouterProvider(activeProvider.value)
      && !providerModels.value.some(model => model.id === activeModel.value)
  })

  const isLoadingActiveProviderModels = computed(() => {
    return providersStore.isLoadingModels[activeProvider.value] || false
  })

  const activeProviderModelError = computed(() => {
    return providersStore.modelLoadError[activeProvider.value] || null
  })

  const temperature = useProfileSetting<number>(
    'consciousness.active-temperature',
    0.7,
    persistenceOptions,
  )

  const topP = useProfileSetting<number>(
    'consciousness.active-top-p',
    1.0,
    persistenceOptions,
  )

  // Saved slider values do not imply consent to override provider defaults.
  // All request paths consume these projections; disabled fields stay undefined.
  const activeTemperature = computed(() => settingsStore.temperatureEnabled ? temperature.value : undefined)
  const activeTopP = computed(() => settingsStore.topPEnabled ? topP.value : undefined)

  const filteredModels = computed(() => {
    if (!modelSearchQuery.value.trim()) {
      return providerModels.value
    }

    const query = modelSearchQuery.value.toLowerCase().trim()
    return providerModels.value.filter(model =>
      model.name.toLowerCase().includes(query)
      || model.id.toLowerCase().includes(query)
      || (model.description && model.description.toLowerCase().includes(query)),
    )
  })

  function resetModelSelection() {
    activeModel.reset()
    activeCustomModelName.reset()
    expandedDescriptions.reset()
    modelSearchQuery.reset()
  }

  // A model id belongs to the catalog of the provider it was picked from, so
  // clear the selection whenever the provider changes. This used to live only
  // in the consciousness settings page, so provider changes made elsewhere
  // (onboarding, character cards, provider deletion) kept the previous
  // provider's model and chat requests failed upstream with model_not_found.
  //
  // The watcher is synchronous on purpose: call sites assign the provider
  // first and a new model right after, so a
  // deferred reset would wipe the model they just chose. Synchronous flush
  // makes "set provider, then set model" a safe, ordered operation.
  //
  // Issue #1761: https://github.com/moeru-ai/airi/issues/1761
  watch(activeProvider, (provider, oldProvider) => {
    if (provider === oldProvider)
      return

    activeModel.value = ''
    activeCustomModelName.value = ''
  }, { flush: 'sync' })

  async function loadModelsForProvider(provider: string) {
    if (providersStore.supportsModelListing(provider)) {
      await providersStore.fetchModelsForProvider(provider)
    }
  }

  /**
   * The models of a provider. Every list is empty when the app starts, so the first read loads the list. A chat request
   * takes the context window and the image input of its model from it. After a failed load, a settings page loads again.
   */
  async function getModelsForProvider(provider: string) {
    if (!providersStore.supportsModelListing(provider))
      return []

    const status = providersStore.providerRuntimeState[provider]?.modelStatus ?? 'idle'
    if (status === 'idle' || status === 'loading')
      await loadModelsForProvider(provider)
    return providersStore.getModelsForProvider(provider)
  }

  /**
   * The thinking of a provider and model, for the settings page and for every request. Both read this one result, so
   * the page shows the choice that a request carries.
   *
   * The provider reads its saved config, so a protocol without controls lists none, and a thinking mode of the provider
   * settings names the default.
   */
  function reasoningOf(provider: string, model: string): ReasoningSelection {
    const offered = providersStore.findProviderDefinition(provider)?.capabilities?.chat?.reasoning?.of(model, providerConfigStore.getProviderConfig(provider))
    if (!offered)
      return NO_REASONING
    const setting = reasoningSettingOf(settingsStore, provider, model)

    // OpenRouter applies the model default to a model that its live catalog does not list, and to a model that must
    // think when thinking is off. A model that must think offers no Off.
    if (isOpenRouterProvider(provider)) {
      const listed = providersStore.getModelsForProvider(provider).find(candidate => candidate.id === model)
      if (!listed)
        return NO_REASONING
      if (listed.reasoning?.mandatory === true) {
        const choices = offered.choices.filter(choice => choice !== 'disabled')
        const requested = setting === 'default' || setting === 'disabled' ? undefined : resolveReasoning({ choices }, setting)
        return { choices, default: offered.default, requested }
      }
    }

    return { ...offered, requested: setting === 'default' ? undefined : resolveReasoning(offered, setting) }
  }

  /**
   * Resolves a provider with the thinking that the owner chose for the model, for every Consciousness input path.
   *
   * `model` is the model of the request. A chat turn passes the model of the session character,
   * which can differ from the selection of this store.
   */
  async function getChatProviderInstance(provider: string, model: string) {
    const { requested } = reasoningOf(provider, model)
    return providersStore.getChatProviderInstance(provider, requested === undefined ? undefined : { reasoning: requested })
  }

  const configured = computed(() => {
    return !!activeProvider.value && !!activeModel.value
  })

  /** Whether chat can send. The `prompt-api` provider runs without a selected model. */
  const chatReady = computed(() => {
    return !!activeProvider.value && (!!activeModel.value || activeProvider.value === 'prompt-api')
  })

  async function resetState() {
    activeProvider.reset()
    resetModelSelection()
    temperature.reset()
    topP.reset()
    await settingsStore.setTemperatureEnabled(false)
    await settingsStore.setTopPEnabled(false)
  }

  return {
    // State
    configured,
    chatReady,
    activeProvider,
    activeModel,
    activeTemperature,
    activeTopP,
    temperature,
    topP,
    customModelName: activeCustomModelName,
    expandedDescriptions,
    modelSearchQuery,

    // Computed
    supportsModelListing,
    providerModels,
    activeModelRequiresReasoning,
    activeModelUsesProviderReasoningDefault,
    isLoadingActiveProviderModels,
    activeProviderModelError,
    filteredModels,

    // Actions
    resetModelSelection,
    loadModelsForProvider,
    getModelsForProvider,
    reasoningOf,
    getChatProviderInstance,
    resetState,
  }
}, {
  synced: {
    state: true,
  },
})
