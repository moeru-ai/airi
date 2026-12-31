<script setup lang="ts">
import type { SpeechProvider } from '@proj-airi/provider-inference'

import { OPENAI_REALTIME_SPEECH_MODEL, OPENAI_REALTIME_SPEED_RANGE, resolveOpenAIRealtimeSpeechModel } from '@proj-airi/provider-inference'
import {
  SpeechPlayground,
  SpeechProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useProviderValidation } from '@proj-airi/stage-ui/composables/use-provider-validation'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert, Button, FieldCombobox, FieldRange } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)
const { t } = useI18n()

const defaultVoiceSettings = {
  speed: 1.0,
}

// Get provider metadata
const providerId = 'openai-audio-speech'
const defaultModel = OPENAI_REALTIME_SPEECH_MODEL

const speed = ref<number>(1.0)

// Model selection
const model = computed({
  // A saved Speech API model, such as tts-1, uses its Realtime replacement.
  get: () => resolveOpenAIRealtimeSpeechModel(providers.value[providerId]?.model as string | undefined),
  set: (value) => {
    if (!providers.value[providerId])
      providers.value[providerId] = {}
    providers.value[providerId].model = value
  },
})

// Load models and voices
const providerModels = computed(() => {
  return providersStore.getModelsForProvider(providerId)
})

const isLoadingModels = computed(() => {
  return providersStore.isLoadingModels[providerId] || false
})

// Check if API key is configured
const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)

// Filter voices based on the selected model's compatibility
const availableVoices = computed(() => {
  const allVoices = speechStore.availableVoices[providerId] || []
  const selectedModel = model.value || defaultModel

  // Filter voices to only show those compatible with the selected model
  return allVoices.filter((voice) => {
    // If voice has no compatibleModels array, include it (backward compatibility)
    if (!voice.compatibleModels || voice.compatibleModels.length === 0) {
      return true
    }
    // Check if the selected model is in the voice's compatibleModels array
    return voice.compatibleModels.includes(selectedModel)
  })
})

// Load models and voices on mount
onMounted(async () => {
  // A fresh profile has no provider record, and the model list stays empty without one.
  await providersStore.initializeProvider(providerId)
  await providersStore.loadModelsForConfiguredProviders()
  await providersStore.fetchModelsForProvider(providerId)
  // Load voices
  // NOTE: OpenAI does not provide an API endpoint to retrieve available voices.
  // Voices are hardcoded in provider metadata - this is a provider limitation, not an application limitation.
  await speechStore.loadVoicesForProvider(providerId)
})

// Generate speech with OpenAI-specific parameters
async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance<SpeechProvider>(providerId)
  if (!provider) {
    throw new Error('Failed to initialize speech provider')
  }

  // Get provider configuration
  const providerConfig = providerStore.getProviderConfig(providerId)

  // Use the reactive model computed property (not a local variable)
  const modelToUse = model.value || defaultModel

  return await speechStore.speech(
    provider,
    modelToUse,
    input,
    voiceId,
    {
      ...providerConfig,
      ...defaultVoiceSettings,
    },
  )
}

watch(speed, async () => {
  const providerConfig = providerStore.getProviderConfig(providerId)
  providerConfig.speed = speed.value
})

watch(model, async () => {
  const providerConfig = providerStore.getProviderConfig(providerId)
  providerConfig.model = model.value
  // Reload voices when the model changes so that compatibility filtering applies.
  await speechStore.loadVoicesForProvider(providerId)
})

const {
  isValidating,
  isValid,
  isCheckPassed,
  validationMessage,
  forceValid,
} = useProviderValidation(providerId)
</script>

<template>
  <SpeechProviderSettings
    :provider-id="providerId"
    :default-model="defaultModel"
    :additional-settings="defaultVoiceSettings"
  >
    <!-- The advanced section starts collapsed, so the status shows here. -->
    <template #basic-settings="{ hasPendingConfigUpdate }">
      <Alert v-if="!isValid && isValidating === 0 && validationMessage" tone="danger" :title="t('settings.dialogs.onboarding.validationFailed')">
        <div :class="['whitespace-pre-wrap', 'break-words']">
          {{ validationMessage }}
        </div>
        <template #actions>
          <Button size="sm" color="red" @click="forceValid">
            {{ t('settings.pages.providers.common.continueAnyway') }}
          </Button>
        </template>
      </Alert>
      <Alert v-if="isCheckPassed && !hasPendingConfigUpdate" tone="success" :title="t('settings.dialogs.onboarding.validationSuccess')" />
    </template>

    <!-- Voice settings specific to OpenAI -->
    <template #voice-settings>
      <!-- Model selection -->
      <FieldCombobox
        v-model="model"
        :label="t('settings.pages.providers.provider.common.fields.field.model.label')"
        :description="t('settings.pages.providers.provider.common.fields.field.model.speech-description')"
        :options="providerModels.map(m => ({ value: m.id, label: m.name }))"
        :disabled="isLoadingModels || providerModels.length === 0"
        :placeholder="t('settings.pages.providers.provider.common.fields.field.model.placeholder')"
      />
      <!-- Speed control - common to most providers -->
      <FieldRange
        v-model="speed"
        :label="t('settings.pages.providers.provider.common.fields.field.speed.label')"
        :description="t('settings.pages.providers.provider.common.fields.field.speed.description')"
        :min="OPENAI_REALTIME_SPEED_RANGE.min"
        :max="OPENAI_REALTIME_SPEED_RANGE.max" :step="0.01"
      />
    </template>

    <template #playground>
      <SpeechPlayground
        :available-voices="availableVoices"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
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
