import type {} from 'pinia-plugin-synced'

import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { refManualReset } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed } from 'vue'

import { useProviderStore } from '../../providers/provider'

// The settings that this module reads and writes.
defineProfileSetting('vision', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('vision', 'active-provider', { syncGroup: 'preferences' })
defineProfileSetting('vision', 'active-model', { syncGroup: 'preferences' })
defineProfileSetting('vision', 'active-custom-model', { syncGroup: 'preferences' })
defineProfileSetting('vision', 'ollama-thinking-enabled', { syncGroup: 'preferences' })
defineProfileSetting('vision', 'use-for-chat', { syncGroup: 'preferences' })
defineProfileSetting('vision', 'use-for-tool-images', { syncGroup: 'preferences' })

export const useVisionStore = defineStore('vision', () => {
  const providersStore = useProviderStore()

  // Pinia synchronization owns live cross-window state. localStorage only
  // loads and saves durable values for this synchronized store.
  const persistenceOptions = { listenToChanges: false }
  const enabled = useProfileSetting('vision.enabled', true, persistenceOptions)

  const activeProvider = useProfileSetting('vision.active-provider', '', persistenceOptions)
  const activeModel = useProfileSetting('vision.active-model', '', persistenceOptions)
  const activeCustomModelName = useProfileSetting('vision.active-custom-model', '', persistenceOptions)
  const ollamaThinkingEnabled = useProfileSetting('vision.ollama-thinking-enabled', false, persistenceOptions)
  const useForChat = useProfileSetting('vision.use-for-chat', true, persistenceOptions)
  /** Whether the vision model reads the images that tools return, such as computer-use screenshots. */
  const useForToolImages = useProfileSetting('vision.use-for-tool-images', true, persistenceOptions)
  const modelSearchQuery = refManualReset('')

  const supportsModelListing = computed(() => {
    return providersStore.supportsModelListing(activeProvider.value)
  })

  const providerModels = computed(() => {
    if (!activeProvider.value)
      return []

    return providersStore.getModelsForProvider(activeProvider.value)
  })

  const isLoadingActiveProviderModels = computed(() => {
    if (!activeProvider.value)
      return false

    return providersStore.isLoadingModels[activeProvider.value] || false
  })

  const activeProviderModelError = computed(() => {
    if (!activeProvider.value)
      return null

    return providersStore.modelLoadError[activeProvider.value] || null
  })

  const configured = computed(() => {
    return enabled.value && !!activeProvider.value && !!activeModel.value
  })

  function resetModelSelection() {
    activeModel.reset()
    activeCustomModelName.reset()
    modelSearchQuery.reset()
  }

  async function loadModelsForProvider(provider: string) {
    if (providersStore.supportsModelListing(provider)) {
      await providersStore.fetchModelsForProvider(provider)
    }
  }

  async function getModelsForProvider(provider: string) {
    if (providersStore.supportsModelListing(provider)) {
      return providersStore.getModelsForProvider(provider)
    }

    return []
  }

  /**
   * Selects the default vision provider and enables vision.
   *
   * Only this explicit selection applies the catalog default of the provider as the model.
   * A provider without a catalog default keeps an empty model until the user selects one.
   */
  async function selectProvider(provider: string) {
    enabled.value = true
    if (activeProvider.value === provider)
      return
    activeProvider.value = provider
    resetModelSelection()
    await loadModelsForProvider(provider)
    activeModel.value = providersStore.getDefaultModelForProvider(provider) ?? ''
  }

  function resetState() {
    enabled.reset()
    useForChat.reset()
    useForToolImages.reset()
    activeProvider.reset()
    resetModelSelection()
  }

  return {
    enabled,
    useForChat,
    useForToolImages,
    activeProvider,
    activeModel,
    customModelName: activeCustomModelName,
    ollamaThinkingEnabled,
    modelSearchQuery,

    supportsModelListing,
    providerModels,
    isLoadingActiveProviderModels,
    activeProviderModelError,
    configured,

    resetModelSelection,
    selectProvider,
    loadModelsForProvider,
    getModelsForProvider,
    resetState,
  }
}, {
  synced: {
    actions: ['selectProvider'],
    state: true,
  },
})
