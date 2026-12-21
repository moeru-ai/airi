<script setup lang="ts">
import type { SpeechProvider } from '@proj-airi/provider-inference'

import { getCachedWebGPUCapabilities } from '@proj-airi/stage-shared/webgpu'
import {
  SpeechPlayground,
  SpeechProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { getDefaultKokoroModel } from '@proj-airi/stage-ui/workers/kokoro/constants'
import { Callout, ComboboxSelect } from '@proj-airi/ui'
import { cloneDeep } from 'es-toolkit'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const providerId = 'kokoro-local'
const defaultModel = 'kokoro-82m'
const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { t } = useI18n()

// Get available voices for Kokoro
const availableVoices = computed(() => {
  return speechStore.availableVoices[providerId] || []
})

// Get provider config
const providerConfig = computed(() => {
  return providerStore.getProviderConfig(providerId)
})

// Check if WebGPU is supported
const hasWebGPU = ref(false)
const fp16Supported = ref(false)

// Track voices loading state
const voicesLoading = ref(false)

// Get provider models from store
const providerModels = computed(() => {
  return providersStore.getModelsForProvider(providerId)
})

// Model loading state
const modelsLoading = computed(() => {
  return providersStore.isLoadingModels[providerId] || false
})

// Model computed property
const model = computed({
  get(): string {
    const currentValue = providerConfig.value?.model as string
    if (currentValue)
      return currentValue

    return getDefaultKokoroModel(hasWebGPU.value, fp16Supported.value)
  },
  set(val: string) {
    const config = providerStore.getProviderConfig(providerId)
    config.model = val
  },
})

// Model options for the dropdown
const modelOptions = computed(() => {
  return providerModels.value.map(m => ({
    label: m.name,
    value: m.id,
  }))
})

// Generate speech with Kokoro-specific parameters
async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  try {
    const provider = await providersStore.getProviderInstance(providerId) as SpeechProvider
    if (!provider) {
      console.error('[Kokoro Playground] Failed to get provider instance')
      throw new Error('Failed to initialize speech provider')
    }

    const config = providerStore.getProviderConfig(providerId)
    const selectedModel = config.model as string | undefined || defaultModel

    const result = await speechStore.speech(
      provider,
      selectedModel,
      input,
      voiceId,
      {
        ...config,
      },
    )

    return result
  }
  catch (error) {
    console.error('[Kokoro Playground] Error generating speech:', error)
    throw error
  }
}

onMounted(async () => {
  // Check WebGPU support
  // NOTICE: Uses synchronous check for initial render. The cached result from
  // detectWebGPU() is populated by the providers store during initialization.
  const capabilities = getCachedWebGPUCapabilities()
  hasWebGPU.value = capabilities?.supported ?? (typeof navigator !== 'undefined' && !!navigator.gpu)
  fp16Supported.value = capabilities?.fp16Supported ?? false

  try {
    voicesLoading.value = true

    // Fetch available models first
    await providersStore.fetchModelsForProvider(providerId)

    const config = providerStore.getProviderConfig(providerId)

    // Persist the default model if none is saved yet so validation passes on first visit
    if (!config.model) {
      config.model = getDefaultKokoroModel(hasWebGPU.value)
    }

    // Clone nested reactive values before the synchronized action sends its arguments.
    const configSnapshot = cloneDeep(config)
    const validationResult = await providersStore.validateProviderConfig(providerId, configSnapshot)
    if (validationResult.valid) {
      // Load the initial model
      await providersStore.loadProviderModel(providerId, configSnapshot)

      await speechStore.loadVoicesForProvider(providerId)
    }
    else {
      console.error('Failed to validate Kokoro provider config', config, validationResult)
    }
  }
  finally {
    voicesLoading.value = false
  }
})

// Watch for model changes and reload model + voices
watch(model, async (newValue) => {
  if (newValue) {
    try {
      voicesLoading.value = true

      const config = providerStore.getProviderConfig(providerId)
      // Clone nested reactive values before the synchronized action sends its arguments.
      const configSnapshot = cloneDeep(config)
      const validationResult = await providersStore.validateProviderConfig(providerId, configSnapshot)

      if (validationResult.valid) {
        // Load the model using the capability with progress tracking
        await providersStore.loadProviderModel(providerId, configSnapshot)

        // Then reload voices
        await speechStore.loadVoicesForProvider(providerId)
      }
    }
    catch (error) {
      console.error('[Kokoro Settings] Error in model watcher:', error)
    }
    finally {
      voicesLoading.value = false
    }
  }
})
</script>

<template>
  <SpeechProviderSettings
    :provider-id="providerId"
    :default-model="defaultModel"
  >
    <template #voice-settings>
      <!-- Model Selection -->
      <div class="space-y-3">
        <Callout :label="t('settings.pages.providers.provider.kokoro-local.fields.field.model.label')">
          <div>
            <p>{{ t('settings.pages.providers.provider.kokoro-local.fields.field.model.description') }}</p>
          </div>
        </Callout>
        <div>
          <ComboboxSelect
            v-model="model"
            :options="modelOptions"
            :disabled="modelsLoading"
            :placeholder="t('settings.pages.providers.provider.common.fields.field.model.placeholder')"
          />
        </div>
      </div>
    </template>

    <!-- Replace the default playground with our standalone component -->
    <template #playground>
      <SpeechPlayground
        :available-voices="availableVoices"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="true"
        :voices-loading="voicesLoading"
        :default-text="t('settings.pages.providers.provider.kokoro-local.playground.default-text')"
      />
    </template>
  </SpeechProviderSettings>
</template>

<route lang="yaml">
  meta:
    layout: settings
    stageTransition:
      name: slide
</route>
