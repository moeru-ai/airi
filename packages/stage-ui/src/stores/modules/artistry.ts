import type { ArtistryGlobals, ComfyUIWorkflowTemplate } from '@proj-airi/stage-shared'
import type {} from 'pinia-plugin-synced'
import type { MaybeRef } from 'vue'

import { OPENAI_IMAGE_DEFAULTS } from '@proj-airi/stage-shared'
import { defineDeviceSetting, defineProfileSetting, useDeviceSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, ref, unref, watch } from 'vue'

import { resolveModuleSelection } from '../../services/airi-card-modules'

// The settings that this module reads and writes.
defineProfileSetting('artistry', 'provider', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'model', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'prompt-prefix', { syncGroup: 'preferences' })
defineProfileSetting('artistry', 'nanobanana-api-key', { syncGroup: 'providers', secret: true })
defineProfileSetting('artistry', 'nanobanana-model', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'nanobanana-resolution', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'openai-image-api-key', { syncGroup: 'providers', secret: true })
defineProfileSetting('artistry', 'openai-image-base-url', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'openai-image-model', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'openai-image-width', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'openai-image-height', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'replicate-api-key', { syncGroup: 'providers', secret: true })
defineProfileSetting('artistry', 'replicate-default-model', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'replicate-aspect-ratio', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'replicate-inference-steps', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'comfyui-active-workflow', { syncGroup: 'preferences' })
defineProfileSetting('artistry', 'comfyui-saved-workflows', { syncGroup: 'preferences' })
defineProfileSetting('artistry', 'provider-options', { syncGroup: 'providers' })
defineDeviceSetting('comfyui', 'server-url')

export interface ResolvedArtistryConfig {
  provider?: string
  model?: string
  promptPrefix?: string
  options?: Record<string, unknown>
  globals: ArtistryGlobals
}

export const useArtistryStore = defineStore('artistry', () => {
  // Pinia synchronization is the only cross-window state channel. These refs
  // still load and save durable values, but storage events must not echo a
  // second copy of the same state between Electron renderers.
  const persistenceOptions = { listenToChanges: false }

  // --- Persistent Global Settings (User Preferences) ---
  const globalProvider = useProfileSetting<string>('artistry.provider', 'none', persistenceOptions)
  const globalModel = useProfileSetting<string>('artistry.model', '', persistenceOptions)
  const globalPromptPrefix = useProfileSetting<string>('artistry.prompt-prefix', '', persistenceOptions)
  const globalProviderOptions = useProfileSetting<Record<string, unknown> | undefined>('artistry.provider-options', undefined, persistenceOptions)

  // --- Active settings (transient, can be overridden by cards) ---
  const cardSelection = ref({ provider: '', model: '' })
  const defaultPromptPrefix = ref(globalPromptPrefix.value)
  const providerOptions = ref(globalProviderOptions.value)

  // --- ComfyUI provider settings ---
  const comfyuiServerUrl = useDeviceSetting<string>(
    'comfyui.server-url',
    'http://localhost:8188',
    persistenceOptions,
  )
  const comfyuiSavedWorkflows = useProfileSetting<ComfyUIWorkflowTemplate[]>(
    'artistry.comfyui-saved-workflows',
    [],
    persistenceOptions,
  )
  const comfyuiActiveWorkflow = useProfileSetting<string>(
    'artistry.comfyui-active-workflow',
    '',
    persistenceOptions,
  )

  // --- Replicate provider settings ---
  const replicateApiKey = useProfileSetting<string>('artistry.replicate-api-key', '', persistenceOptions)
  const replicateDefaultModel = useProfileSetting<string>(
    'artistry.replicate-default-model',
    'black-forest-labs/flux-schnell',
    persistenceOptions,
  )
  const replicateAspectRatio = useProfileSetting<string>(
    'artistry.replicate-aspect-ratio',
    '16:9',
    persistenceOptions,
  )
  const replicateInferenceSteps = useProfileSetting<number>(
    'artistry.replicate-inference-steps',
    4,
    persistenceOptions,
  )

  // --- Nano Banana (Google AI Studio) provider settings ---
  const nanobananaApiKey = useProfileSetting<string>('artistry.nanobanana-api-key', '', persistenceOptions)
  const nanobananaModel = useProfileSetting<string>(
    'artistry.nanobanana-model',
    'gemini-3.1-flash-image-preview',
    persistenceOptions,
  )
  const nanobananaResolution = useProfileSetting<string>(
    'artistry.nanobanana-resolution',
    '1K',
    persistenceOptions,
  )

  const openaiImageApiKey = useProfileSetting<string>('artistry.openai-image-api-key', '', persistenceOptions)
  const openaiImageBaseUrl = useProfileSetting<string>('artistry.openai-image-base-url', OPENAI_IMAGE_DEFAULTS.baseUrl, persistenceOptions)
  const openaiImageModel = useProfileSetting<string>('artistry.openai-image-model', OPENAI_IMAGE_DEFAULTS.model, persistenceOptions)
  const openaiImageWidth = useProfileSetting<string>('artistry.openai-image-width', '', persistenceOptions)
  const openaiImageHeight = useProfileSetting<string>('artistry.openai-image-height', '', persistenceOptions)

  // The generic model can still hold a Replicate model or ComfyUI workflow after a provider switch.
  const globalSelection = computed(() => ({
    provider: globalProvider.value,
    model: globalProvider.value === 'openai-image' ? openaiImageModel.value : globalModel.value,
  }))
  const activeSelection = computed(() => resolveModuleSelection(cardSelection.value, globalSelection.value))
  const activeProvider = computed(() => activeSelection.value.provider)
  const activeModel = computed(() => activeSelection.value.model)

  /**
   * Resets active settings to match current global user preferences.
   * This is typically called when switching to a card with no overrides.
   */
  function resetToGlobal() {
    cardSelection.value = { provider: '', model: '' }
    defaultPromptPrefix.value = globalPromptPrefix.value
    providerOptions.value = globalProviderOptions.value
  }

  /**
   * Hard resets both global persistent settings and active transient state.
   */
  function resetState() {
    // Reset persistent globals
    globalProvider.reset()
    globalModel.reset()
    globalPromptPrefix.reset()
    globalProviderOptions.reset()

    comfyuiServerUrl.reset()
    comfyuiSavedWorkflows.reset()
    comfyuiActiveWorkflow.reset()
    replicateApiKey.reset()
    replicateDefaultModel.reset()
    replicateAspectRatio.reset()
    replicateInferenceSteps.reset()
    nanobananaApiKey.reset()
    nanobananaModel.reset()
    nanobananaResolution.reset()
    openaiImageApiKey.reset()
    openaiImageBaseUrl.reset()
    openaiImageModel.reset()
    openaiImageWidth.reset()
    openaiImageHeight.reset()

    // Sync active state
    resetToGlobal()
  }

  // Character overrides apply after the global defaults change.
  watch(globalPromptPrefix, val => defaultPromptPrefix.value = val)

  const configured = computed(() => {
    if (!activeProvider.value)
      return false

    if (activeProvider.value === 'none')
      return false

    if (activeProvider.value === 'replicate') {
      return !!replicateApiKey.value
    }

    if (activeProvider.value === 'comfyui') {
      return !!comfyuiServerUrl.value
    }

    if (activeProvider.value === 'nanobanana') {
      return !!nanobananaApiKey.value
    }

    if (activeProvider.value === 'openai-image') {
      return !!openaiImageApiKey.value.trim() && !!openaiImageBaseUrl.value.trim() && !!openaiImageModel.value.trim()
    }

    return true
  })

  const artistryGlobals = computed(() => ({
    comfyuiServerUrl: comfyuiServerUrl.value,
    comfyuiSavedWorkflows: comfyuiSavedWorkflows.value,
    comfyuiActiveWorkflow: comfyuiActiveWorkflow.value,
    replicateApiKey: replicateApiKey.value,
    replicateDefaultModel: replicateDefaultModel.value,
    replicateAspectRatio: replicateAspectRatio.value,
    replicateInferenceSteps: replicateInferenceSteps.value,
    nanobananaApiKey: nanobananaApiKey.value,
    nanobananaModel: nanobananaModel.value,
    nanobananaResolution: nanobananaResolution.value,
    openaiImageApiKey: openaiImageApiKey.value,
    openaiImageBaseUrl: openaiImageBaseUrl.value,
    openaiImageModel: openaiImageModel.value,
    openaiImageWidth: openaiImageWidth.value,
    openaiImageHeight: openaiImageHeight.value,
  }))

  return {
    configured,
    artistryGlobals,
    // Active settings (transient, resolved per card)
    cardSelection,
    activeProvider,
    activeModel,
    defaultPromptPrefix,
    providerOptions,

    // Global settings (persistent user preferences)
    globalSelection,
    globalProvider,
    globalModel,
    globalPromptPrefix,
    globalProviderOptions,

    // ComfyUI provider config
    comfyuiServerUrl,
    comfyuiSavedWorkflows,
    comfyuiActiveWorkflow,

    // Replicate provider config
    replicateApiKey,
    replicateDefaultModel,
    replicateAspectRatio,
    replicateInferenceSteps,

    // Nano Banana provider config
    nanobananaApiKey,
    nanobananaModel,
    nanobananaResolution,
    openaiImageApiKey,
    openaiImageBaseUrl,
    openaiImageModel,
    openaiImageWidth,
    openaiImageHeight,

    resetToGlobal,
    resetState,
  }
}, {
  synced: {
    state: true,
  },
})

/**
 * Resolves Artistry configuration from a Pinia store instance.
 *
 * This utility handles the divergence between Vue components (where Pinia state is auto-unwrapped)
 * and headless service/tool contexts (where state properties remain as Refs).
 *
 * @example
 * resolveArtistryConfigFromStore(useArtistryStore()).provider
 * // => 'none'
 */
export function resolveArtistryConfigFromStore(store: {
  activeProvider: MaybeRef<string>
  activeModel: MaybeRef<string>
  defaultPromptPrefix: MaybeRef<string>
  providerOptions: MaybeRef<Record<string, unknown> | undefined>
} & { [Key in keyof ArtistryGlobals]: MaybeRef<ArtistryGlobals[Key]> }): ResolvedArtistryConfig {
  return {
    provider: unref(store.activeProvider),
    model: unref(store.activeModel),
    promptPrefix: unref(store.defaultPromptPrefix),
    options: unref(store.providerOptions),
    globals: {
      comfyuiServerUrl: unref(store.comfyuiServerUrl),
      comfyuiSavedWorkflows: unref(store.comfyuiSavedWorkflows),
      comfyuiActiveWorkflow: unref(store.comfyuiActiveWorkflow),
      replicateApiKey: unref(store.replicateApiKey),
      replicateDefaultModel: unref(store.replicateDefaultModel),
      replicateAspectRatio: unref(store.replicateAspectRatio),
      replicateInferenceSteps: unref(store.replicateInferenceSteps),
      nanobananaApiKey: unref(store.nanobananaApiKey),
      nanobananaModel: unref(store.nanobananaModel),
      nanobananaResolution: unref(store.nanobananaResolution),
      openaiImageApiKey: unref(store.openaiImageApiKey),
      openaiImageBaseUrl: unref(store.openaiImageBaseUrl),
      openaiImageModel: unref(store.openaiImageModel),
      openaiImageWidth: unref(store.openaiImageWidth),
      openaiImageHeight: unref(store.openaiImageHeight),
    },
  }
}
