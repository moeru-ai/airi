import type { ArtistryGlobals, ComfyUIWorkflowTemplate } from '@proj-airi/stage-shared'
import type {} from 'pinia-plugin-synced'

import { artistryGlobalsSchema, isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { defineDeviceSetting, defineProfileSetting, useDeviceSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { parse } from 'valibot'
import { computed, isRef, ref, watch } from 'vue'

// The settings that this module reads and writes.
defineProfileSetting('artistry', 'provider', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'model', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'prompt-prefix', { syncGroup: 'preferences' })
defineProfileSetting('artistry', 'nanobanana-api-key', { syncGroup: 'providers', secret: true })
defineProfileSetting('artistry', 'nanobanana-model', { syncGroup: 'providers' })
defineProfileSetting('artistry', 'nanobanana-resolution', { syncGroup: 'providers' })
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
  options?: Record<string, any>
  globals: ArtistryGlobals
}

/** A disabled renderer must not pass saved workflows or keys to a generation request. */
export function disabledArtistryConfig() {
  return {
    provider: 'none',
    model: '',
    promptPrefix: '',
    globals: parse(artistryGlobalsSchema, { comfyuiServerUrl: '' }),
  } satisfies ResolvedArtistryConfig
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
  const globalProviderOptions = useProfileSetting<Record<string, any> | undefined>('artistry.provider-options', undefined, persistenceOptions)

  // --- Active settings (transient, can be overridden by cards) ---
  const activeProvider = ref(globalProvider.value)
  const activeModel = ref(globalModel.value)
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

  /**
   * Resets active settings to match current global user preferences.
   * This is typically called when switching to a card with no overrides.
   */
  function resetToGlobal() {
    activeProvider.value = globalProvider.value
    activeModel.value = globalModel.value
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

    // Sync active state
    resetToGlobal()
  }

  // Sync active state when global state changes (e.g. from Settings page)
  // NOTICE: We only sync if the active state currently matches the global state (i.e. no card override is active),
  // OR we just sync anyway and let airi-card's watch override it again if a card is active.
  // The latter is simpler and more predictable.
  watch(globalProvider, val => activeProvider.value = val)
  watch(globalModel, val => activeModel.value = val)
  watch(globalPromptPrefix, val => defaultPromptPrefix.value = val)

  const configured = computed(() => {
    if (isCustomProvidersDisabled() || !activeProvider.value)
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

    return true
  })

  const artistryGlobals = computed(() => isCustomProvidersDisabled()
    ? disabledArtistryConfig().globals
    : ({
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
      }))

  return {
    configured,
    artistryGlobals,
    // Active settings (transient, resolved per card)
    activeProvider,
    activeModel,
    defaultPromptPrefix,
    providerOptions,

    // Global settings (persistent user preferences)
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
 * @param store - The artistry store instance (from useArtistryStore())
 */
export function resolveArtistryConfigFromStore(store: any): ResolvedArtistryConfig {
  if (isCustomProvidersDisabled())
    return disabledArtistryConfig()

  const unwrap = (val: any) => {
    if (isRef(val))
      return val.value

    if (val && typeof val === 'object' && 'value' in val && Object.keys(val).length === 1)
      return val.value

    return val
  }

  return {
    provider: unwrap(store.activeProvider),
    model: unwrap(store.activeModel),
    promptPrefix: unwrap(store.defaultPromptPrefix),
    options: unwrap(store.providerOptions),
    globals: {
      comfyuiServerUrl: unwrap(store.comfyuiServerUrl),
      comfyuiSavedWorkflows: unwrap(store.comfyuiSavedWorkflows),
      comfyuiActiveWorkflow: unwrap(store.comfyuiActiveWorkflow),
      replicateApiKey: unwrap(store.replicateApiKey),
      replicateDefaultModel: unwrap(store.replicateDefaultModel),
      replicateAspectRatio: unwrap(store.replicateAspectRatio),
      replicateInferenceSteps: unwrap(store.replicateInferenceSteps),
      nanobananaApiKey: unwrap(store.nanobananaApiKey),
      nanobananaModel: unwrap(store.nanobananaModel),
      nanobananaResolution: unwrap(store.nanobananaResolution),
    },
  }
}
